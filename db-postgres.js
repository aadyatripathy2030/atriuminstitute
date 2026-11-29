// Postgres backend for db.js. Used when DATABASE_URL is set. Targets Render
// Postgres but works against any standard Postgres 13+ (gen_random_uuid is
// built-in from 13).

const crypto = require('crypto');
const { Pool } = require('pg');

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) throw new Error('db-postgres.js loaded but DATABASE_URL is not set');

// Render's internal database URLs do not require SSL; external ones do.
// PG_SSL=1 forces SSL on; PG_SSL=0 forces it off; otherwise we infer from
// the host (Render external hostnames contain ".render.com").
function shouldUseSsl() {
  if (process.env.PG_SSL === '1') return true;
  if (process.env.PG_SSL === '0') return false;
  return /\.render\.com/.test(DATABASE_URL);
}

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: shouldUseSsl() ? { rejectUnauthorized: false } : false,
  max: parseInt(process.env.PG_POOL_MAX, 10) || 10,
});

pool.on('error', (err) => {
  console.error('Postgres pool error:', err.message);
});

async function q(text, params) {
  const result = await pool.query(text, params);
  return result.rows;
}

function normalizeEmail(e) {
  return String(e || '').trim().toLowerCase();
}

function normalizeRole(r) {
  return r === 'parent' ? 'parent' : 'student';
}

const USER_COLS = 'id, email, role, verified, created_at, link_code, age, country, grade_level, consent_required, consent_granted_at, is_admin, stripe_customer_id, stripe_subscription_id, subscription_status, subscription_plan, current_period_end, school_name, school_district, is_private_school, state_code';

// 8-character link code from an unambiguous alphabet (no 0/O, 1/I/L).
// Formatted as XXXX-XXXX for display; stored without the dash.
const LINK_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function newLinkCode() {
  let s = '';
  const bytes = crypto.randomBytes(8);
  for (let i = 0; i < 8; i++) s += LINK_CODE_ALPHABET[bytes[i] % LINK_CODE_ALPHABET.length];
  return s;
}
function normaliseLinkCode(code) {
  return String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

// Loose validation for country name strings. The client picks from a curated
// dropdown; here we just guard against absurd input.
function isValidCountry(s) {
  return typeof s === 'string' && s.trim().length >= 2 && s.trim().length <= 80;
}

// COPPA federal floor is 13. Some states have stricter rules; encode them here
// when we want to enforce them. For MVP we apply the 13 floor uniformly.
function consentRequiredForAge(age) {
  if (typeof age !== 'number' || isNaN(age)) return false;
  return age < 13;
}

// ---------- Users ----------
async function findUser(email) {
  email = normalizeEmail(email);
  const rows = await q(`select ${USER_COLS} from users where email = $1 limit 1`, [email]);
  return rows[0] || null;
}

async function getUser(id) {
  const rows = await q(`select ${USER_COLS} from users where id = $1 limit 1`, [id]);
  return rows[0] || null;
}

async function findUserByLinkCode(code) {
  code = normaliseLinkCode(code);
  if (code.length !== 8) return null;
  const rows = await q(`select ${USER_COLS} from users where link_code = $1 limit 1`, [code]);
  return rows[0] || null;
}

async function upsertUser(email, role) {
  email = normalizeEmail(email);
  role = normalizeRole(role);
  // Insert if new (with a fresh link_code); if existing, leave role and
  // link_code alone (re-signup must not change either).
  for (let attempt = 0; attempt < 5; attempt++) {
    const linkCode = newLinkCode();
    try {
      const rows = await q(
        `insert into users (email, role, link_code)
         values ($1, $2, $3)
         on conflict (email) do update set email = excluded.email
         returning ${USER_COLS}`,
        [email, role, linkCode],
      );
      return rows[0];
    } catch (e) {
      // Extremely rare: link_code collision. Retry with a new code.
      if (e.code === '23505' && /link_code/.test(e.detail || '')) continue;
      throw e;
    }
  }
  throw new Error('Could not allocate a unique link_code after several attempts');
}

async function markVerified(userId) {
  const rows = await q(
    `update users set verified = true where id = $1 and verified = false returning ${USER_COLS}`,
    [userId],
  );
  if (rows[0]) return rows[0];
  return getUser(userId);
}

async function updateUserProfile(userId, { age, country, gradeLevel, schoolName, schoolDistrict, isPrivateSchool, stateCode }) {
  const cleanAge = (typeof age === 'number' && age >= 4 && age <= 120) ? Math.floor(age) : null;
  const cleanCountry = isValidCountry(country) ? country.trim() : null;
  const cleanGrade = (typeof gradeLevel === 'number' && gradeLevel >= 1 && gradeLevel <= 12) ? Math.floor(gradeLevel) : null;
  const cleanSchool = (typeof schoolName === 'string' && schoolName.trim().length) ? schoolName.trim().slice(0, 200) : null;
  const cleanDistrict = (typeof schoolDistrict === 'string' && schoolDistrict.trim().length) ? schoolDistrict.trim().slice(0, 200) : null;
  // is_private_school is tri-state at the call site (true / false / undefined-no-change).
  // Pass null when the caller doesn't want to touch it.
  const cleanPrivate = (typeof isPrivateSchool === 'boolean') ? isPrivateSchool : null;
  const cleanState = (typeof stateCode === 'string' && /^[A-Za-z]{2}$/.test(stateCode)) ? stateCode.toUpperCase() : null;
  const consentRequired = consentRequiredForAge(cleanAge);
  const rows = await q(
    `update users
     set age = coalesce($2, age),
         country = coalesce($3, country),
         grade_level = coalesce($4, grade_level),
         school_name = coalesce($5, school_name),
         school_district = coalesce($6, school_district),
         is_private_school = coalesce($7, is_private_school),
         state_code = coalesce($8, state_code),
         consent_required = case when $9::boolean then true else consent_required end
     where id = $1
     returning ${USER_COLS}`,
    [userId, cleanAge, cleanCountry, cleanGrade, cleanSchool, cleanDistrict, cleanPrivate, cleanState, consentRequired],
  );
  const u = rows[0] || null;
  // Bookkeeping: if the user typed a US district that isn't in our seed
  // list, add it as a user-sourced row so the next person typing the
  // same district sees it in the autocomplete.
  if (u && cleanDistrict && cleanCountry && /^united states$/i.test(cleanCountry) && !cleanPrivate) {
    // Best-effort. Never fail the profile update because of a district
    // bookkeeping write.
    try { await recordUserDistrict(cleanDistrict, u); } catch (_e) {}
  }
  return u;
}

async function grantConsent(studentUserId) {
  const rows = await q(
    `update users set consent_granted_at = coalesce(consent_granted_at, now()) where id = $1 returning ${USER_COLS}`,
    [studentUserId],
  );
  return rows[0] || null;
}

// ---------- Verification codes ----------
const CODE_TTL_MS = 15 * 60 * 1000;

function generateCode() {
  return String(require('crypto').randomInt(100000, 1000000));
}

async function createCode(email) {
  email = normalizeEmail(email);
  await q('delete from verification_codes where email = $1', [email]);
  const code = generateCode();
  const expiresAt = new Date(Date.now() + CODE_TTL_MS);
  await q(
    'insert into verification_codes (email, code, expires_at) values ($1, $2, $3)',
    [email, code, expiresAt],
  );
  return code;
}

// Throw away any outstanding code for this email (too many wrong guesses).
async function clearCodes(email) {
  await q('delete from verification_codes where email = $1', [normalizeEmail(email)]);
}

async function verifyCode(email, code) {
  email = normalizeEmail(email);
  code = String(code).trim();
  const rows = await q(
    'select id, used, expires_at from verification_codes where email = $1 and code = $2 limit 1',
    [email, code],
  );
  const c = rows[0];
  if (!c) return { ok: false, reason: 'invalid' };
  if (c.used) return { ok: false, reason: 'used' };
  if (new Date(c.expires_at).getTime() < Date.now()) return { ok: false, reason: 'expired' };
  await q('update verification_codes set used = true where id = $1', [c.id]);
  return { ok: true };
}

// ---------- Sessions ----------
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

async function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  await q(
    'insert into sessions (token, user_id, expires_at) values ($1, $2, $3)',
    [token, userId, expiresAt],
  );
  return token;
}

async function getSession(token) {
  if (!token) return null;
  const rows = await q('select token, user_id, expires_at from sessions where token = $1 limit 1', [token]);
  const s = rows[0];
  if (!s) return null;
  if (new Date(s.expires_at).getTime() < Date.now()) {
    await q('delete from sessions where token = $1', [token]);
    return null;
  }
  // Match the legacy field name used elsewhere in the code.
  return { token: s.token, userId: s.user_id, expiresAt: new Date(s.expires_at).getTime() };
}

async function deleteSession(token) {
  if (!token) return;
  await q('delete from sessions where token = $1', [token]);
}

// ---------- Per-user progress ----------
async function getProgress(userId, key) {
  const rows = await q('select data from progress where user_id = $1 and key = $2 limit 1', [userId, key]);
  return rows[0] ? rows[0].data : null;
}

// Referral codes live in the KV store under 'refcode_v1' ({ code }).
async function findUserIdByReferralCode(code) {
  const rows = await q(`select user_id from progress where key = 'refcode_v1' and data->>'code' = $1 limit 1`, [String(code)]);
  return rows[0] ? rows[0].user_id : null;
}

async function getAllProgress(userId) {
  const rows = await q('select key, data, updated_at from progress where user_id = $1', [userId]);
  const out = {};
  let latest = 0;
  for (const r of rows) {
    out[r.key] = r.data;
    const t = new Date(r.updated_at).getTime();
    if (t > latest) latest = t;
  }
  if (latest) out.__updatedAt = latest;
  return out;
}

async function setProgress(userId, key, value) {
  await q(
    `insert into progress (user_id, key, data, updated_at)
     values ($1, $2, $3::jsonb, now())
     on conflict (user_id, key) do update set data = excluded.data, updated_at = excluded.updated_at`,
    [userId, key, JSON.stringify(value)],
  );
}

// ---------- Parent / student linking ----------

// Either party (student or parent) can enter the OTHER party's link_code to
// establish a connection. We figure out which side is which from each user's
// role, and we set `consent_granted_at` on the student if the new link is
// active and the student was waiting for parental consent.
async function createLinkFromCode(initiatedByUserId, otherLinkCode) {
  const me = await getUser(initiatedByUserId);
  if (!me) return { ok: false, reason: 'not-signed-in' };
  const other = await findUserByLinkCode(otherLinkCode);
  if (!other) return { ok: false, reason: 'invalid-code' };
  if (other.id === me.id) return { ok: false, reason: 'self' };
  if (me.role === other.role) return { ok: false, reason: 'same-role' };

  const parentId = me.role === 'parent' ? me.id : other.id;
  const studentId = me.role === 'student' ? me.id : other.id;

  // Two-sided approval: the link is created as 'pending' and only flips
  // to 'active' when the OTHER party explicitly approves it. This
  // prevents a parent (or student) from being silently associated with
  // the wrong child / parent by someone who happens to know their link
  // code. The initiator's approval is implicit (they typed the code);
  // the other side must approve via /api/me/links/:id/approve.
  const rows = await q(
    `insert into parent_student_links (parent_user_id, student_user_id, status, initiated_by_user_id)
     values ($1, $2, 'pending', $3)
     on conflict (parent_user_id, student_user_id)
       do update set status = case
         -- Already active: keep it that way.
         when parent_student_links.status = 'active' then 'active'
         -- Previously rejected, now re-initiated: reset to pending so
         -- the other side gets a fresh shot at approving.
         else 'pending'
       end,
       initiated_by_user_id = $3
     returning id, parent_user_id, student_user_id, status, created_at, confirmed_at, initiated_by_user_id`,
    [parentId, studentId, initiatedByUserId],
  );
  return { ok: true, link: rows[0], other };
}

// The other side approves a pending link. Only the user who DIDN'T
// initiate the link may approve it; the initiator's side is implicit.
async function approveLink(linkId, approverUserId) {
  // Find the link and confirm the approver is the "other" side.
  const rows = await q(
    `select id, parent_user_id, student_user_id, status, initiated_by_user_id
       from parent_student_links where id = $1 limit 1`,
    [linkId],
  );
  const link = rows[0];
  if (!link) return { ok: false, reason: 'not-found' };
  if (link.status === 'active') return { ok: true, link, already: true };
  if (link.status === 'rejected') return { ok: false, reason: 'rejected' };
  const isParticipant = link.parent_user_id === approverUserId || link.student_user_id === approverUserId;
  if (!isParticipant) return { ok: false, reason: 'not-allowed' };
  if (link.initiated_by_user_id === approverUserId) return { ok: false, reason: 'cannot-self-approve' };
  const updated = await q(
    `update parent_student_links
        set status = 'active', confirmed_at = now()
      where id = $1
      returning id, parent_user_id, student_user_id, status, created_at, confirmed_at`,
    [linkId],
  );
  // Approval alone never grants parental consent: under COPPA that has to
  // be the parent's signed consent (recordParentalConsent below). If that
  // parent already signed and the child is now confirming them, unlock.
  let consentGranted = false;
  if (approverUserId === link.student_user_id) {
    const signed = await q(
      `select 1 from parental_consents where parent_user_id = $1 and student_user_id = $2 and revoked_at is null limit 1`,
      [link.parent_user_id, link.student_user_id],
    );
    if (signed.length) { await grantConsent(link.student_user_id); consentGranted = true; }
  }
  return { ok: true, link: updated[0], consentGranted };
}

// Either side can reject a pending invitation. After rejection, the
// initiator can start a new request, which resets the row to pending.
async function rejectLink(linkId, requestingUserId) {
  const rows = await q(
    `update parent_student_links
        set status = 'rejected'
      where id = $1
        and (parent_user_id = $2 or student_user_id = $2)
        and status = 'pending'
      returning id, parent_user_id, student_user_id, status`,
    [linkId, requestingUserId],
  );
  if (!rows.length) return { ok: false, reason: 'not-found-or-already-resolved' };
  return { ok: true, link: rows[0] };
}

// Pending invitations the given user can act on. Excludes invitations
// the user themselves initiated.
async function listPendingLinksForUser(userId) {
  return q(
    `select l.id, l.parent_user_id, l.student_user_id, l.status, l.created_at,
            l.initiated_by_user_id,
            init.email as initiated_by_email,
            init.role as initiated_by_role,
            other.email as other_email
       from parent_student_links l
       join users init on init.id = l.initiated_by_user_id
       join users other on other.id = case
         when l.parent_user_id = $1 then l.student_user_id
         else l.parent_user_id
       end
      where l.status = 'pending'
        and (l.parent_user_id = $1 or l.student_user_id = $1)
        and l.initiated_by_user_id <> $1
      order by l.created_at desc`,
    [userId],
  );
}

async function setStripeCustomerId(userId, customerId) {
  const rows = await q(
    `update users set stripe_customer_id = $2 where id = $1 returning ${USER_COLS}`,
    [userId, customerId],
  );
  return rows[0] || null;
}

async function countActiveSubscribers() {
  const rows = await q(`select count(*)::int as n from users where subscription_status in ('active', 'trialing')`);
  return rows[0] ? rows[0].n : 0;
}

async function findUserByStripeCustomerId(customerId) {
  const rows = await q(
    `select ${USER_COLS} from users where stripe_customer_id = $1 limit 1`,
    [customerId],
  );
  return rows[0] || null;
}

async function updateSubscription(userId, fields) {
  const rows = await q(
    `update users
       set stripe_subscription_id = coalesce($2, stripe_subscription_id),
           subscription_status   = coalesce($3, subscription_status),
           current_period_end    = coalesce($4, current_period_end),
           subscription_plan     = coalesce($5, subscription_plan)
     where id = $1
     returning ${USER_COLS}`,
    [
      userId,
      fields.stripe_subscription_id ?? null,
      fields.subscription_status ?? null,
      fields.current_period_end ?? null,
      fields.plan ?? null,
    ],
  );
  return rows[0] || null;
}

async function listLinkedStudents(parentUserId) {
  return q(
    `select u.id, u.email, u.role, u.link_code, u.age, u.country, u.consent_required, u.consent_granted_at, u.created_at,
            l.status as link_status, l.created_at as linked_at
     from parent_student_links l
     join users u on u.id = l.student_user_id
     where l.parent_user_id = $1
     order by l.created_at desc`,
    [parentUserId],
  );
}

async function listLinkedParents(studentUserId) {
  return q(
    `select u.id, u.email, u.role, u.link_code, u.created_at,
            l.status as link_status, l.created_at as linked_at
     from parent_student_links l
     join users u on u.id = l.parent_user_id
     where l.student_user_id = $1
     order by l.created_at desc`,
    [studentUserId],
  );
}

async function isParentOfStudent(parentUserId, studentUserId) {
  const rows = await q(
    `select 1 from parent_student_links
     where parent_user_id = $1 and student_user_id = $2 and status = 'active' limit 1`,
    [parentUserId, studentUserId],
  );
  return rows.length > 0;
}

async function deleteLink(linkId, requestingUserId) {
  const rows = await q(
    `delete from parent_student_links
     where id = $1 and (parent_user_id = $2 or student_user_id = $2)
     returning id`,
    [linkId, requestingUserId],
  );
  return rows.length > 0;
}

// ---------- Quiz attempts ----------

async function logQuizAttempt(userId, attempt) {
  const {
    courseId, bookId, sectionIdx, sectionKind = 'section',
    score, total, passed, startedAt = null,
    answers = [],
  } = attempt;
  // attempt_number is computed atomically inside the INSERT so concurrent
  // submissions don't collide on the same number.
  // duration_seconds is computed if both started_at and now are known.
  const startedTs = startedAt ? new Date(startedAt) : null;
  const duration = startedTs ? Math.max(0, Math.round((Date.now() - startedTs.getTime()) / 1000)) : null;
  const rows = await q(
    `insert into quiz_attempts (
       user_id, course_id, book_id, section_idx, section_kind,
       score, total, passed, started_at, answers, attempt_number, duration_seconds
     )
     values (
       $1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb,
       (select coalesce(max(attempt_number), 0) + 1 from quiz_attempts
         where user_id = $1 and course_id = $2 and book_id = $3
           and section_idx = $4 and section_kind = $5),
       $11
     )
     returning id, completed_at, attempt_number, duration_seconds`,
    [userId, courseId, bookId, sectionIdx, sectionKind, score, total, passed, startedAt, JSON.stringify(answers), duration],
  );
  await logActivity(userId, passed ? 'quiz_pass' : 'quiz_fail', {
    courseId, bookId, sectionIdx, sectionKind, score, total,
    attemptNumber: rows[0].attempt_number,
    durationSeconds: rows[0].duration_seconds,
  });
  await updateSectionMastery(userId, {
    courseId, bookId, sectionIdx, sectionKind, score, total, passed,
    duration: rows[0].duration_seconds,
  });
  return rows[0];
}

async function listQuizAttempts(userId, opts = {}) {
  const limit = Math.min(parseInt(opts.limit, 10) || 200, 1000);
  return q(
    `select id, course_id, book_id, section_idx, section_kind, score, total, passed,
            started_at, completed_at, attempt_number, duration_seconds, answers
     from quiz_attempts where user_id = $1 order by completed_at desc limit $2`,
    [userId, limit],
  );
}

// Sections that the student has failed at least N times. Useful for the
// "weak topics" surface on the parent dashboard.
async function listWeakSections(userId, minFailures = 2) {
  return q(
    `select course_id, book_id, section_idx, section_kind, count(*) filter (where not passed) as failures
     from quiz_attempts
     where user_id = $1
     group by course_id, book_id, section_idx, section_kind
     having count(*) filter (where not passed) >= $2
     order by failures desc, course_id, book_id, section_idx`,
    [userId, minFailures],
  );
}

// ---------- Activity log ----------

async function logActivity(userId, kind, meta) {
  await q(
    `insert into activity_log (user_id, kind, meta) values ($1, $2, $3::jsonb)`,
    [userId, kind, JSON.stringify(meta || {})],
  );
}

async function listActivity(userId, opts = {}) {
  const limit = Math.min(parseInt(opts.limit, 10) || 50, 500);
  return q(
    `select id, kind, meta, created_at from activity_log
     where user_id = $1 order by created_at desc limit $2`,
    [userId, limit],
  );
}

// ---------- Profiles ----------
const STUDENT_PROFILE_COLS = 'user_id, display_name, school_name, grade_level, subjects, study_plan_courses, study_goal, timezone, reminder_enabled, reminder_frequency, reminder_time_local, reminder_content, parent_authorised_reminders, last_reminder_sent_at, ai_model_preference, learning_style, preferred_study_time, career_interest, hobbies, confidence_subjects, help_subjects, survey_completed_at, survey_skipped, updated_at';
const PARENT_PROFILE_COLS = 'user_id, display_name, relationship, timezone, weekly_digest_enabled, weekly_digest_day, weekly_digest_time_local, last_digest_sent_at, updated_at';

async function getStudentProfile(userId) {
  const rows = await q(`select ${STUDENT_PROFILE_COLS} from student_profiles where user_id = $1`, [userId]);
  return rows[0] || null;
}

async function getParentProfile(userId) {
  const rows = await q(`select ${PARENT_PROFILE_COLS} from parent_profiles where user_id = $1`, [userId]);
  return rows[0] || null;
}

// COALESCE-based upsert: only updates fields the caller passed. Validation /
// allow-listing happens in the server handler, not here.
async function upsertStudentProfile(userId, fields) {
  const f = fields || {};
  const arr = (v) => Array.isArray(v) ? v : (v == null ? null : [v]);
  const rows = await q(
    `insert into student_profiles (
       user_id, display_name, school_name, grade_level, subjects, study_plan_courses,
       study_goal, timezone, reminder_enabled, reminder_frequency, reminder_time_local,
       reminder_content, parent_authorised_reminders, ai_model_preference
     ) values ($1,$2,$3,$4,coalesce($5::text[],'{}'),coalesce($6::text[],'{}'),
               $7,$8,coalesce($9,false),coalesce($10,'weekly'),coalesce($11::time,'17:00'),
               coalesce($12,'generic'),coalesce($13,false),coalesce($14,'balanced'))
     on conflict (user_id) do update set
       display_name = coalesce($2, student_profiles.display_name),
       school_name = coalesce($3, student_profiles.school_name),
       grade_level = coalesce($4, student_profiles.grade_level),
       subjects = coalesce($5::text[], student_profiles.subjects),
       study_plan_courses = coalesce($6::text[], student_profiles.study_plan_courses),
       study_goal = coalesce($7, student_profiles.study_goal),
       timezone = coalesce($8, student_profiles.timezone),
       reminder_enabled = coalesce($9, student_profiles.reminder_enabled),
       reminder_frequency = coalesce($10, student_profiles.reminder_frequency),
       reminder_time_local = coalesce($11::time, student_profiles.reminder_time_local),
       reminder_content = coalesce($12, student_profiles.reminder_content),
       parent_authorised_reminders = coalesce($13, student_profiles.parent_authorised_reminders),
       ai_model_preference = coalesce($14, student_profiles.ai_model_preference),
       updated_at = now()
     returning ${STUDENT_PROFILE_COLS}`,
    [
      userId,
      f.displayName ?? null,
      f.schoolName ?? null,
      f.gradeLevel ?? null,
      arr(f.subjects),
      arr(f.studyPlanCourses),
      f.studyGoal ?? null,
      f.timezone ?? null,
      f.reminderEnabled ?? null,
      f.reminderFrequency ?? null,
      f.reminderTimeLocal ?? null,
      f.reminderContent ?? null,
      f.parentAuthorisedReminders ?? null,
      f.aiModelPreference ?? null,
    ],
  );
  return rows[0];
}

// Post-signup survey. Saves all answered fields and stamps
// survey_completed_at. Caller passes raw values; this helper applies the
// allow-list and persists. Skipping is a separate call (markSurveySkipped).
async function saveStudentSurvey(userId, fields) {
  const f = fields || {};
  const arr = (v) => Array.isArray(v) ? v.map(String).slice(0, 12) : null;
  const LEARNING_STYLES = new Set(['visual', 'hands_on', 'reading', 'video', 'mixed']);
  const TIME_PREFS = new Set(['morning', 'after_school', 'evening', 'weekend', 'flexible']);
  const learningStyle = (typeof f.learningStyle === 'string' && LEARNING_STYLES.has(f.learningStyle)) ? f.learningStyle : null;
  const studyTime = (typeof f.preferredStudyTime === 'string' && TIME_PREFS.has(f.preferredStudyTime)) ? f.preferredStudyTime : null;
  const careerInterest = (typeof f.careerInterest === 'string') ? f.careerInterest.trim().slice(0, 500) : null;
  const hobbies = (typeof f.hobbies === 'string') ? f.hobbies.trim().slice(0, 500) : null;
  const studyGoal = (typeof f.studyGoal === 'string') ? f.studyGoal.trim().slice(0, 2000) : null;
  const confidence = arr(f.confidenceSubjects);
  const help = arr(f.helpSubjects);

  // Ensure a profile row exists before the targeted survey update.
  await upsertStudentProfile(userId, {});

  const rows = await q(
    `update student_profiles set
       learning_style = coalesce($2, learning_style),
       preferred_study_time = coalesce($3, preferred_study_time),
       career_interest = coalesce($4, career_interest),
       hobbies = coalesce($5, hobbies),
       study_goal = coalesce($6, study_goal),
       confidence_subjects = coalesce($7::text[], confidence_subjects),
       help_subjects = coalesce($8::text[], help_subjects),
       survey_completed_at = now(),
       survey_skipped = false,
       updated_at = now()
     where user_id = $1
     returning ${STUDENT_PROFILE_COLS}`,
    [userId, learningStyle, studyTime, careerInterest, hobbies, studyGoal, confidence, help],
  );
  return rows[0] || null;
}

async function markSurveySkipped(userId) {
  await upsertStudentProfile(userId, {});
  const rows = await q(
    `update student_profiles set survey_skipped = true, updated_at = now() where user_id = $1 returning ${STUDENT_PROFILE_COLS}`,
    [userId],
  );
  return rows[0] || null;
}

async function upsertParentProfile(userId, fields) {
  const f = fields || {};
  const rows = await q(
    `insert into parent_profiles (
       user_id, display_name, relationship, timezone,
       weekly_digest_enabled, weekly_digest_day, weekly_digest_time_local
     ) values ($1,$2,coalesce($3,'parent'),$4,coalesce($5,true),coalesce($6,0),coalesce($7::time,'09:00'))
     on conflict (user_id) do update set
       display_name = coalesce($2, parent_profiles.display_name),
       relationship = coalesce($3, parent_profiles.relationship),
       timezone = coalesce($4, parent_profiles.timezone),
       weekly_digest_enabled = coalesce($5, parent_profiles.weekly_digest_enabled),
       weekly_digest_day = coalesce($6, parent_profiles.weekly_digest_day),
       weekly_digest_time_local = coalesce($7::time, parent_profiles.weekly_digest_time_local),
       updated_at = now()
     returning ${PARENT_PROFILE_COLS}`,
    [
      userId,
      f.displayName ?? null,
      f.relationship ?? null,
      f.timezone ?? null,
      f.weeklyDigestEnabled ?? null,
      f.weeklyDigestDay ?? null,
      f.weeklyDigestTimeLocal ?? null,
    ],
  );
  return rows[0];
}

// Called by a parent for one of their linked students: turn the under-13
// reminder allow-flag on or off. Authorisation is checked server-side.
async function setParentAuthorisedReminders(studentUserId, allow) {
  const rows = await q(
    `insert into student_profiles (user_id, parent_authorised_reminders)
     values ($1, $2)
     on conflict (user_id) do update set parent_authorised_reminders = excluded.parent_authorised_reminders, updated_at = now()
     returning ${STUDENT_PROFILE_COLS}`,
    [studentUserId, !!allow],
  );
  return rows[0];
}

// Mark a reminder / digest as just sent. Used by the cron endpoint.
async function markReminderSent(studentUserId) {
  await q('update student_profiles set last_reminder_sent_at = now() where user_id = $1', [studentUserId]);
}
async function markDigestSent(parentUserId) {
  await q('update parent_profiles set last_digest_sent_at = now() where user_id = $1', [parentUserId]);
}

// All students whose reminder *could* fire now. The caller filters by
// local-time-of-day, day-of-week, and the under-13 parent-authorisation
// rule — we don't try to express that in SQL.
async function listReminderCandidates() {
  return q(
    `select u.id as user_id, u.email, u.age, u.consent_required,
            sp.display_name, sp.timezone, sp.reminder_enabled, sp.reminder_frequency,
            sp.reminder_time_local, sp.reminder_content,
            sp.parent_authorised_reminders, sp.last_reminder_sent_at
     from student_profiles sp
     join users u on u.id = sp.user_id
     where sp.reminder_enabled = true
       and sp.timezone is not null`,
    [],
  );
}

async function listDigestCandidates() {
  return q(
    `select u.id as user_id, u.email,
            pp.display_name, pp.timezone, pp.weekly_digest_enabled,
            pp.weekly_digest_day, pp.weekly_digest_time_local, pp.last_digest_sent_at
     from parent_profiles pp
     join users u on u.id = pp.user_id
     where pp.weekly_digest_enabled = true
       and pp.timezone is not null`,
    [],
  );
}

// ---------- AI usage tracking ----------
async function recordAiUsage(rec) {
  await q(
    `insert into ai_usage (user_id, user_email, intent, model, input_tokens, output_tokens,
                           cache_read_tokens, cache_creation_tokens, cost_usd)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      rec.userId || null,
      rec.userEmail || null,
      rec.intent || null,
      rec.model || 'unknown',
      rec.inputTokens | 0,
      rec.outputTokens | 0,
      rec.cacheReadTokens | 0,
      rec.cacheCreationTokens | 0,
      Number(rec.costUsd) || 0,
    ],
  );
}

async function listAiUsage(opts = {}) {
  const limit = Math.min(parseInt(opts.limit, 10) || 200, 1000);
  const params = [];
  let where = '';
  if (opts.userId) {
    params.push(opts.userId);
    where = `where user_id = $${params.length}`;
  }
  params.push(limit);
  return q(
    `select id, user_id, user_email, intent, model, input_tokens, output_tokens,
            cache_read_tokens, cache_creation_tokens, cost_usd, created_at
     from ai_usage ${where} order by created_at desc limit $${params.length}`,
    params,
  );
}

async function summariseAiUsage(opts = {}) {
  const params = [];
  let where = '';
  if (opts.userId) {
    params.push(opts.userId);
    where = `where user_id = $${params.length}`;
  }
  const totalsRow = await q(
    `select coalesce(sum(cost_usd),0) as cost,
            coalesce(sum(input_tokens),0) as input_tokens,
            coalesce(sum(output_tokens),0) as output_tokens,
            coalesce(sum(cache_read_tokens),0) as cache_read_tokens,
            coalesce(sum(cache_creation_tokens),0) as cache_creation_tokens,
            count(*) as calls
     from ai_usage ${where}`,
    params,
  );
  const byIntent = await q(
    `select coalesce(intent,'(none)') as intent,
            count(*) as calls,
            sum(cost_usd) as cost
     from ai_usage ${where} group by intent order by cost desc nulls last`,
    params,
  );
  const byModel = await q(
    `select model, count(*) as calls, sum(cost_usd) as cost,
            sum(input_tokens) as input_tokens,
            sum(output_tokens) as output_tokens
     from ai_usage ${where} group by model order by cost desc`,
    params,
  );
  const byDay = await q(
    `select date_trunc('day', created_at)::date as day,
            count(*) as calls,
            sum(cost_usd) as cost
     from ai_usage ${where}
     group by day order by day desc limit 30`,
    params,
  );
  return {
    totals: totalsRow[0] || {},
    byIntent,
    byModel,
    byDay,
  };
}

// ---------- Cached lessons ----------
async function getCachedLesson(courseId, bookId, sectionIdx, sectionKind = 'section') {
  const rows = await q(
    `select content, model, updated_at from cached_lessons
     where course_id = $1 and book_id = $2 and section_idx = $3 and section_kind = $4 limit 1`,
    [courseId, bookId, sectionIdx, sectionKind],
  );
  return rows[0] || null;
}

async function saveCachedLesson(courseId, bookId, sectionIdx, sectionKind, content, model) {
  await q(
    `insert into cached_lessons (course_id, book_id, section_idx, section_kind, content, model)
     values ($1, $2, $3, $4, $5, $6)
     on conflict (course_id, book_id, section_idx, section_kind) do update
     set content = excluded.content, model = excluded.model, updated_at = now()`,
    [courseId, bookId, sectionIdx, sectionKind || 'section', content, model || null],
  );
}

async function clearCachedLesson(courseId, bookId, sectionIdx, sectionKind = 'section') {
  await q(
    `delete from cached_lessons
     where course_id = $1 and book_id = $2 and section_idx = $3 and section_kind = $4`,
    [courseId, bookId, sectionIdx, sectionKind],
  );
}

// ---------- Study plan ----------
async function getStudyPlan(userId) {
  const rows = await q(
    'select user_id, goal_text, target_date, course_id, plan_json, created_at, updated_at from study_plans where user_id = $1 limit 1',
    [userId],
  );
  return rows[0] || null;
}

async function upsertStudyPlan(userId, fields) {
  const rows = await q(
    `insert into study_plans (user_id, goal_text, target_date, course_id, plan_json)
     values ($1, $2, $3::date, $4, $5::jsonb)
     on conflict (user_id) do update set
       goal_text = excluded.goal_text,
       target_date = excluded.target_date,
       course_id = excluded.course_id,
       plan_json = excluded.plan_json,
       updated_at = now()
     returning user_id, goal_text, target_date, course_id, plan_json, created_at, updated_at`,
    [userId, fields.goalText || '', fields.targetDate || null, fields.courseId || null, JSON.stringify(fields.planJson || {})],
  );
  return rows[0];
}

async function deleteStudyPlan(userId) {
  await q('delete from study_plans where user_id = $1', [userId]);
}

// ---------- Admin: cross-user summaries ----------

async function adminListUsers(opts = {}) {
  const limit = Math.min(parseInt(opts.limit, 10) || 200, 1000);
  return q(
    `select u.id, u.email, u.role, u.verified, u.created_at, u.age, u.country,
            u.consent_required, u.consent_granted_at, u.is_admin,
            (select count(*) from quiz_attempts qa where qa.user_id = u.id) as quiz_attempts,
            (select count(*) from quiz_attempts qa where qa.user_id = u.id and qa.passed) as quiz_passed,
            (select count(*) from activity_log a where a.user_id = u.id) as activity_count,
            (select coalesce(sum(au.cost_usd), 0) from ai_usage au where au.user_id = u.id) as cost_usd
     from users u
     order by u.created_at desc
     limit $1`,
    [limit],
  );
}

async function adminStats() {
  const rows = await q(
    `select
       (select count(*) from users) as users_total,
       (select count(*) from users where role = 'student') as students_total,
       (select count(*) from users where role = 'parent') as parents_total,
       (select count(*) from users where verified) as users_verified,
       (select count(*) from users where consent_required) as students_consent_required,
       (select count(*) from users where consent_required and consent_granted_at is not null) as students_consent_granted,
       (select count(*) from parent_student_links) as links_total,
       (select count(*) from quiz_attempts) as quiz_attempts_total,
       (select count(*) from quiz_attempts where passed) as quiz_attempts_passed,
       (select count(*) from sessions where expires_at > now()) as active_sessions,
       (select count(*) from cached_lessons) as cached_lessons_total,
       (select count(*) from study_plans) as study_plans_total,
       (select coalesce(sum(cost_usd), 0) from ai_usage) as cost_all_time,
       (select coalesce(sum(cost_usd), 0) from ai_usage where created_at >= now() - interval '24 hours') as cost_24h,
       (select coalesce(sum(cost_usd), 0) from ai_usage where created_at >= now() - interval '30 days') as cost_30d`,
  );
  return rows[0] || {};
}

async function adminRecentActivity(limit = 50) {
  return q(
    `select a.id, a.user_id, u.email, a.kind, a.meta, a.created_at
     from activity_log a
     left join users u on u.id = a.user_id
     order by a.created_at desc
     limit $1`,
    [Math.min(parseInt(limit, 10) || 50, 500)],
  );
}

async function adminUserDetail(userId) {
  const userRows = await q(`select ${USER_COLS} from users where id = $1 limit 1`, [userId]);
  if (!userRows[0]) return null;
  const user = userRows[0];
  const studentProfile = await getStudentProfile(userId);
  const parentProfile = await getParentProfile(userId);
  const links = user.role === 'parent' ? await listLinkedStudents(userId) : await listLinkedParents(userId);
  const attempts = await q(
    `select course_id, book_id, section_idx, section_kind, score, total, passed, attempt_number, completed_at
     from quiz_attempts where user_id = $1 order by completed_at desc limit 50`,
    [userId],
  );
  const activity = await q(
    `select kind, meta, created_at from activity_log where user_id = $1 order by created_at desc limit 50`,
    [userId],
  );
  const usage = await q(
    `select coalesce(sum(cost_usd),0) as cost,
            count(*) as calls,
            coalesce(sum(input_tokens),0) as input_tokens,
            coalesce(sum(output_tokens),0) as output_tokens
     from ai_usage where user_id = $1`,
    [userId],
  );
  return {
    user,
    studentProfile,
    parentProfile,
    links,
    attempts,
    activity,
    usage: usage[0] || {},
  };
}

async function adminUpdateUser(userId, fields) {
  const sets = [];
  const params = [userId];
  let i = 2;
  if (typeof fields.is_admin === 'boolean') { sets.push(`is_admin = $${i++}`); params.push(fields.is_admin); }
  if (typeof fields.verified === 'boolean') { sets.push(`verified = $${i++}`); params.push(fields.verified); }
  if (typeof fields.role === 'string' && ['student', 'parent'].includes(fields.role)) {
    sets.push(`role = $${i++}`); params.push(fields.role);
  }
  if (!sets.length) return null;
  const rows = await q(
    `update users set ${sets.join(', ')} where id = $1 returning ${USER_COLS}`,
    params,
  );
  return rows[0] || null;
}

async function adminDeleteUser(userId) {
  await q('delete from users where id = $1', [userId]);
}

async function adminQuizAnalytics() {
  const hardestQuestions = await q(
    `select course_id, book_id, section_idx,
            jsonb_array_elements(answers)->>'q' as question,
            count(*) filter (where (jsonb_array_elements(answers)->>'correct')::boolean = false) as wrong,
            count(*) as total
     from quiz_attempts
     where jsonb_array_length(answers) > 0
     group by course_id, book_id, section_idx, question
     having count(*) >= 3
     order by 1.0 * count(*) filter (where (jsonb_array_elements(answers)->>'correct')::boolean = false) / count(*) desc
     limit 20`,
  ).catch(() => []);
  const failedSections = await q(
    `select course_id, book_id, section_idx,
            count(*) as attempts,
            count(*) filter (where passed) as passes,
            count(*) filter (where not passed) as fails
     from quiz_attempts
     group by course_id, book_id, section_idx
     having count(*) filter (where not passed) >= 2
     order by fails desc
     limit 20`,
  );
  const courseStats = await q(
    `select course_id, count(*) as attempts, count(*) filter (where passed) as passes, count(distinct user_id) as students
     from quiz_attempts group by course_id order by attempts desc`,
  );
  return { hardestQuestions, failedSections, courseStats };
}

async function adminCostChart() {
  const byDay = await q(
    `select date_trunc('day', created_at)::date as day, sum(cost_usd) as cost, count(*) as calls
     from ai_usage
     where created_at > now() - interval '30 days'
     group by day order by day asc`,
  );
  const topUsers = await q(
    `select au.user_id, u.email, sum(au.cost_usd) as cost, count(*) as calls
     from ai_usage au
     left join users u on u.id = au.user_id
     where au.user_id is not null
     group by au.user_id, u.email
     order by cost desc
     limit 10`,
  );
  const byIntent = await q(
    `select coalesce(intent, '(none)') as intent, count(*) as calls, sum(cost_usd) as cost
     from ai_usage group by intent order by cost desc`,
  );
  return { byDay, topUsers, byIntent };
}

async function adminListSessions() {
  return q(
    `select s.token, s.user_id, u.email, s.created_at, s.expires_at
     from sessions s
     left join users u on u.id = s.user_id
     where s.expires_at > now()
     order by s.created_at desc
     limit 200`,
  );
}

async function adminRevokeSession(token) {
  await q('delete from sessions where token = $1', [token]);
}

async function adminAllLinks() {
  return q(
    `select l.id, l.parent_user_id, p.email as parent_email,
            l.student_user_id, s.email as student_email,
            s.consent_required, s.consent_granted_at, s.age, l.status,
            l.created_at, l.confirmed_at
     from parent_student_links l
     left join users p on p.id = l.parent_user_id
     left join users s on s.id = l.student_user_id
     order by l.created_at desc
     limit 200`,
  );
}

async function adminLessonStats() {
  return q(
    `select course_id, count(*) as cached_count, max(updated_at) as latest_at
     from cached_lessons group by course_id order by course_id`,
  );
}

// ---------- Curriculum (reference data from xlsx imports) ----------
async function listCurriculumSubjects() {
  return q(
    `select id, title, display_order
     from curriculum_subjects
     order by display_order, id`
  );
}

// Filtered course list. opts.subject / opts.grade are both optional.
// grade matches the grade_levels array containing that integer.
// opts.withUnits attaches each course's units (no lessons) — used by the
// courses-home grid so the student sees grade-appropriate units (which
// differ per grade) instead of the legacy book list (which is identical
// across grades that share a legacy course like prealgebra).
async function listCurriculumCourses(opts) {
  opts = opts || {};
  const where = [];
  const params = [];
  if (opts.subject) { params.push(opts.subject); where.push(`subject_id = $${params.length}`); }
  if (opts.grade != null) {
    params.push(opts.grade);
    where.push(`$${params.length}::integer = any(grade_levels)`);
  }
  const sql = `select id, subject_id, title, grade_levels, display_order, total_weeks, total_lessons, legacy_course_id
              from curriculum_courses
              ${where.length ? 'where ' + where.join(' and ') : ''}
              order by display_order, id`;
  const courses = await q(sql, params);
  if (!opts.withUnits || courses.length === 0) return courses;
  // Bulk-fetch units for the matching courses.
  const ids = courses.map(c => c.id);
  const unitSql = order => `select cu.course_id, cu.unit_number, cu.unit_title, cu.weeks,
            (select count(*) from curriculum_lessons cl where cl.course_id = cu.course_id and cl.unit_number = cu.unit_number) as lesson_count
     from curriculum_units cu
     where cu.course_id = any($1::text[])
     order by cu.course_id, ${order}`;
  const units = await withUnitOrder(order => q(unitSql(order), [ids]), 'cu.');
  const byCourse = new Map();
  for (const u of units) {
    if (!byCourse.has(u.course_id)) byCourse.set(u.course_id, []);
    byCourse.get(u.course_id).push({
      unit_number: u.unit_number,
      position: byCourse.get(u.course_id).length + 1,
      unit_title: u.unit_title,
      weeks: u.weeks,
      lesson_count: Number(u.lesson_count) || 0,
    });
  }
  for (const c of courses) c.units = byCourse.get(c.id) || [];
  return courses;
}

// Units sort by display_order when the column exists. If a deploy runs
// before the column is added (42703 = undefined_column), fall back to
// unit_number so the course pages keep working.
async function withUnitOrder(run, alias) {
  try {
    return await run(`coalesce(${alias}display_order, ${alias}unit_number), ${alias}unit_number`);
  } catch (e) {
    if (e && e.code === '42703') return run(`${alias}unit_number`);
    throw e;
  }
}

// Full course detail: course row + its units (each with its lessons).
async function getCurriculumCourseFull(courseId) {
  const courseRows = await q(
    `select id, subject_id, title, grade_levels, display_order, total_weeks, total_lessons, legacy_course_id
     from curriculum_courses where id = $1`,
    [courseId]
  );
  if (!courseRows.length) return null;
  const course = courseRows[0];
  const units = await withUnitOrder(order => q(
    `select unit_number, unit_title, weeks
     from curriculum_units where course_id = $1
     order by ${order}`,
    [courseId]
  ), '');
  const lessons = await q(
    `select unit_number, lesson_number, lesson_title, learning_objective,
            ccss_code, key_concepts, prerequisites, key_vocabulary,
            common_misconceptions, real_world_hook, practices, meta, display_order
     from curriculum_lessons where course_id = $1
     order by display_order, lesson_number`,
    [courseId]
  );
  // Group lessons under their unit.
  const byUnit = new Map();
  for (const l of lessons) {
    if (!byUnit.has(l.unit_number)) byUnit.set(l.unit_number, []);
    byUnit.get(l.unit_number).push(l);
  }
  course.units = units.map((u, i) => ({ ...u, position: i + 1, lessons: byUnit.get(u.unit_number) || [] }));
  return course;
}

// ---------- Cached curriculum lesson quizzes ----------
async function getCurriculumQuiz(courseId, lessonNumber) {
  const rows = await q(
    `select questions, model, created_at
     from curriculum_lesson_quizzes
     where course_id = $1 and lesson_number = $2
     limit 1`,
    [courseId, lessonNumber]
  );
  return rows[0] || null;
}

async function saveCurriculumQuiz(courseId, lessonNumber, questions, model) {
  await q(
    `insert into curriculum_lesson_quizzes (course_id, lesson_number, questions, model, updated_at)
     values ($1, $2, $3::jsonb, $4, now())
     on conflict (course_id, lesson_number)
     do update set questions = excluded.questions, model = excluded.model, updated_at = now()`,
    [courseId, lessonNumber, JSON.stringify(questions), model || null]
  );
}

// ---------- Time tracking + activity summary rollups ----------
async function recordHeartbeat(userId, subject, seconds) {
  const subj = (subject === 'language_arts' || subject === 'english') ? 'language_arts' : 'math';
  const secs = Math.min(Math.max(Math.floor(seconds || 60), 1), 120);
  await q(
    `insert into user_time_tracking (user_id, day, subject, seconds, last_heartbeat_at)
     values ($1, current_date, $2, $3, now())
     on conflict (user_id, day, subject)
     do update set seconds = user_time_tracking.seconds + excluded.seconds,
                   last_heartbeat_at = now()`,
    [userId, subj, secs]
  );
}

// Activity summary for a single user across a date range. Groups by
// subject (math first, then language_arts). Activities are derived
// from activity_log + quiz_attempts. Time spent from user_time_tracking.
async function getActivitySummary(userId, fromDate, toDate) {
  // Tag every legacy + curriculum course with a subject:
  //   english (eng6..eng12), curriculum LA (la-grade*) -> language_arts
  //   everything else -> math
  const subjectExpr = `
    case
      when meta->>'courseId' like 'eng%' then 'language_arts'
      when meta->>'courseId' like 'la-%' then 'language_arts'
      when meta->>'courseId' like 'curr:la-%' then 'language_arts'
      else 'math'
    end`;
  const activityRows = await q(
    `select ${subjectExpr} as subject,
            kind,
            count(*)::int as n
     from activity_log
     where user_id = $1
       and created_at >= $2::date
       and created_at < ($3::date + interval '1 day')
     group by 1, 2`,
    [userId, fromDate, toDate]
  );
  const subjectQuiz = `
    case
      when course_id like 'eng%' then 'language_arts'
      when course_id like 'la-%' then 'language_arts'
      when course_id like 'curr:la-%' then 'language_arts'
      else 'math'
    end`;
  const quizRows = await q(
    `select ${subjectQuiz} as subject,
            count(*) filter (where passed = true)::int as passed,
            count(*) filter (where passed = false)::int as failed,
            coalesce(avg(score::float / nullif(total, 0)), 0)::float as avg_pct,
            coalesce(sum(duration_seconds), 0)::int as quiz_seconds
     from quiz_attempts
     where user_id = $1
       and completed_at >= $2::date
       and completed_at < ($3::date + interval '1 day')
     group by 1`,
    [userId, fromDate, toDate]
  );
  const timeRows = await q(
    `select subject, coalesce(sum(seconds), 0)::int as seconds
     from user_time_tracking
     where user_id = $1 and day >= $2::date and day <= $3::date
     group by subject`,
    [userId, fromDate, toDate]
  );
  // Merge into per-subject blocks.
  const subjects = { math: _emptySubject('Math'), language_arts: _emptySubject('Language Arts') };
  for (const r of activityRows) {
    const b = subjects[r.subject] || subjects.math;
    if (r.kind === 'signin') b.signins += r.n;
    else if (r.kind === 'lesson_started') b.lessons_started += r.n;
    else if (r.kind === 'quiz_started') b.quizzes_started += r.n;
    else if (r.kind === 'study_started') b.study_sessions += r.n;
    else if (r.kind === 'hint_used') b.hints_used += r.n;
  }
  for (const r of quizRows) {
    const b = subjects[r.subject] || subjects.math;
    b.quizzes_passed = r.passed;
    b.quizzes_failed = r.failed;
    b.avg_score_pct = Math.round(100 * r.avg_pct);
  }
  for (const r of timeRows) {
    const b = subjects[r.subject] || subjects.math;
    b.time_spent_seconds = r.seconds;
  }
  // Always math first, then language_arts.
  return [subjects.math, subjects.language_arts];
}

// Admin variant: same rollup but for every student with any activity
// in the range. Returns one entry per (user, subject) pair so the
// admin sees rows grouped by student with Math first, LA second.
async function getActivitySummaryAll(fromDate, toDate) {
  const subjectExpr = `
    case
      when meta->>'courseId' like 'eng%' then 'language_arts'
      when meta->>'courseId' like 'la-%' then 'language_arts'
      when meta->>'courseId' like 'curr:la-%' then 'language_arts'
      else 'math'
    end`;
  const subjectQuiz = `
    case
      when course_id like 'eng%' then 'language_arts'
      when course_id like 'la-%' then 'language_arts'
      when course_id like 'curr:la-%' then 'language_arts'
      else 'math'
    end`;
  const activityRows = await q(
    `select user_id, ${subjectExpr} as subject, kind, count(*)::int as n
     from activity_log
     where created_at >= $1::date and created_at < ($2::date + interval '1 day')
     group by 1, 2, 3`,
    [fromDate, toDate]
  );
  const quizRows = await q(
    `select user_id, ${subjectQuiz} as subject,
            count(*) filter (where passed = true)::int as passed,
            count(*) filter (where passed = false)::int as failed,
            coalesce(avg(score::float / nullif(total, 0)), 0)::float as avg_pct
     from quiz_attempts
     where completed_at >= $1::date and completed_at < ($2::date + interval '1 day')
     group by 1, 2`,
    [fromDate, toDate]
  );
  const timeRows = await q(
    `select user_id, subject, coalesce(sum(seconds), 0)::int as seconds
     from user_time_tracking
     where day >= $1::date and day <= $2::date
     group by 1, 2`,
    [fromDate, toDate]
  );
  // Build per-user per-subject map. Only include users with any signal
  // in any of the three sources.
  const userIds = new Set();
  for (const r of activityRows) userIds.add(r.user_id);
  for (const r of quizRows) userIds.add(r.user_id);
  for (const r of timeRows) userIds.add(r.user_id);
  if (userIds.size === 0) return [];
  const ids = Array.from(userIds);
  const userMap = new Map();
  for (const u of (await q(`select id, email, role from users where id = any($1::uuid[])`, [ids]))) {
    userMap.set(u.id, { user: u, math: _emptySubject('Math'), language_arts: _emptySubject('Language Arts') });
  }
  for (const r of activityRows) {
    const b = userMap.get(r.user_id); if (!b) continue;
    const sub = b[r.subject] || b.math;
    if (r.kind === 'signin') sub.signins += r.n;
    else if (r.kind === 'lesson_started') sub.lessons_started += r.n;
    else if (r.kind === 'quiz_started') sub.quizzes_started += r.n;
    else if (r.kind === 'study_started') sub.study_sessions += r.n;
    else if (r.kind === 'hint_used') sub.hints_used += r.n;
  }
  for (const r of quizRows) {
    const b = userMap.get(r.user_id); if (!b) continue;
    const sub = b[r.subject] || b.math;
    sub.quizzes_passed = r.passed;
    sub.quizzes_failed = r.failed;
    sub.avg_score_pct = Math.round(100 * r.avg_pct);
  }
  for (const r of timeRows) {
    const b = userMap.get(r.user_id); if (!b) continue;
    const sub = b[r.subject] || b.math;
    sub.time_spent_seconds = r.seconds;
  }
  // Output: array sorted by email, with math row + LA row per student.
  const list = Array.from(userMap.values()).sort((a, b) => (a.user.email || '').localeCompare(b.user.email || ''));
  return list.map(b => ({
    user_id: b.user.id,
    email: b.user.email,
    role: b.user.role,
    subjects: [b.math, b.language_arts],
  }));
}

function _emptySubject(title) {
  return {
    subject: title === 'Math' ? 'math' : 'language_arts',
    subject_title: title,
    signins: 0,
    lessons_started: 0,
    quizzes_started: 0,
    quizzes_passed: 0,
    quizzes_failed: 0,
    avg_score_pct: 0,
    study_sessions: 0,
    hints_used: 0,
    time_spent_seconds: 0,
  };
}

// ---------- Streaks (derived from activity_log) ----------
async function getUserStreaks(userId) {
  const rows = await q(
    `select to_char(date(created_at), 'YYYY-MM-DD') as d
     from activity_log
     where user_id = $1
     group by 1 order by 1 desc`,
    [userId]
  );
  if (!rows.length) return { current_streak: 0, longest_streak: 0, last_active: null };
  const active = new Set(rows.map(r => r.d));
  const oneDay = 86400000;
  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  const iso = (d) => d.toISOString().slice(0, 10);
  let cursor = new Date(today);
  if (!active.has(iso(cursor))) cursor = new Date(cursor - oneDay);
  let current = 0;
  while (active.has(iso(cursor))) { current++; cursor = new Date(cursor - oneDay); }
  const sorted = [...active].sort();
  let longest = 0, run = 0, prev = null;
  for (const d of sorted) {
    if (!prev) run = 1;
    else run = ((new Date(d) - new Date(prev)) / oneDay === 1) ? run + 1 : 1;
    if (run > longest) longest = run;
    prev = d;
  }
  return { current_streak: current, longest_streak: longest, last_active: rows[0].d };
}

// ---------- Achievements ----------
const BADGE_CATALOG = [
  { id: 'first_quiz', title: 'First quiz', description: 'Complete your first quiz', icon: '', points: 50 },
  { id: 'first_pass', title: 'First pass', description: 'Pass your first quiz', icon: '', points: 50 },
  { id: 'pass_10', title: 'Quiz Champion', description: 'Pass 10 quizzes', icon: '', points: 100 },
  { id: 'pass_50', title: 'Quiz Legend', description: 'Pass 50 quizzes', icon: '', points: 250 },
  { id: 'pass_100', title: 'Centurion', description: 'Pass 100 quizzes', icon: '', points: 500 },
  { id: 'perfect_5', title: 'Sharpshooter', description: '5 perfect-score quizzes', icon: '', points: 100 },
  { id: 'streak_3', title: 'Streak Starter', description: '3-day streak', icon: '', points: 50 },
  { id: 'streak_7', title: 'Streak Master', description: '7-day streak', icon: '', points: 150 },
  { id: 'streak_30', title: 'Streak Hero', description: '30-day streak', icon: '', points: 500 },
  { id: 'hint_user', title: 'Curious', description: 'Use 5 hints', icon: '', points: 30 },
  { id: 'lesson_5', title: 'Learner', description: 'Start 5 lessons', icon: '', points: 50 },
  { id: 'multi_subject', title: 'Renaissance', description: 'Quizzes in both Math and Language Arts', icon: '', points: 75 },
  { id: 'pod_5', title: 'Daily Solver', description: 'Solve 5 Problems of the Day', icon: '', points: 100 },
  { id: 'photo_1', title: 'First Snap', description: 'Scan and solve your first problem with PhotoAtrium', icon: '', points: 50 },
  { id: 'photo_10', title: 'Photo Sleuth', description: 'Scan 10 problems with PhotoAtrium', icon: '', points: 100 },
  { id: 'photo_50', title: 'Photo Master', description: 'Scan 50 problems with PhotoAtrium', icon: '', points: 250 },
];

async function _evaluateBadges(userId) {
  const attempts = await q(
    `select course_id, score, total, passed, completed_at from quiz_attempts where user_id = $1 order by completed_at asc`,
    [userId]
  );
  const activity = await q(
    `select kind, created_at from activity_log where user_id = $1 order by created_at asc`,
    [userId]
  );
  const streaks = await getUserStreaks(userId);
  const podSolved = await q(
    `select count(*)::int as n from user_pod_attempts where user_id = $1 and correct = true`,
    [userId]
  );
  // Photo-solve count drives the photo_* badges. Read first one so we
  // know when to stamp earned_at (we use the created_at of the Nth row).
  const photoRows = await q(
    `select created_at from photo_solutions where user_id = $1 order by created_at asc`,
    [userId]
  );

  const passes = attempts.filter(a => a.passed);
  const perfect = attempts.filter(a => a.passed && a.score === a.total);
  const hintRows = activity.filter(a => a.kind === 'hint_used');
  const lessons = activity.filter(a => a.kind === 'lesson_started');
  const subjects = new Set(attempts.map(a => {
    const c = a.course_id || '';
    return (c.startsWith('eng') || c.startsWith('la-') || c.startsWith('curr:la-')) ? 'language_arts' : 'math';
  }));

  const nth = (arr, k) => (arr.length >= k ? arr[k - 1].completed_at || arr[k - 1].created_at : null);

  return {
    first_quiz:    attempts.length ? attempts[0].completed_at : null,
    first_pass:    nth(passes, 1),
    pass_10:       nth(passes, 10),
    pass_50:       nth(passes, 50),
    pass_100:      nth(passes, 100),
    perfect_5:     nth(perfect, 5),
    streak_3:      streaks.longest_streak >= 3 ? new Date().toISOString() : null,
    streak_7:      streaks.longest_streak >= 7 ? new Date().toISOString() : null,
    streak_30:     streaks.longest_streak >= 30 ? new Date().toISOString() : null,
    hint_user:     hintRows.length >= 5 ? hintRows[4].created_at : null,
    lesson_5:      lessons.length >= 5 ? lessons[4].created_at : null,
    multi_subject: subjects.size >= 2 ? (attempts[attempts.length - 1] && attempts[attempts.length - 1].completed_at) : null,
    pod_5:         (podSolved[0] && podSolved[0].n >= 5) ? new Date().toISOString() : null,
    photo_1:       photoRows.length >= 1 ? photoRows[0].created_at : null,
    photo_10:      photoRows.length >= 10 ? photoRows[9].created_at : null,
    photo_50:      photoRows.length >= 50 ? photoRows[49].created_at : null,
  };
}

async function getUserAchievements(userId) {
  // 1) Evaluate which badges the user should have based on their data.
  const eval_ = await _evaluateBadges(userId);
  // 2) Insert any newly-earned badges (idempotent).
  for (const [badgeId, ts] of Object.entries(eval_)) {
    if (ts) {
      await q(
        `insert into user_achievements (user_id, badge_id, earned_at)
         values ($1, $2, $3)
         on conflict (user_id, badge_id) do nothing`,
        [userId, badgeId, ts]
      );
    }
  }
  // 3) Read the stored rows (so we have stable earned_at timestamps).
  const stored = await q(
    `select badge_id, earned_at from user_achievements where user_id = $1`,
    [userId]
  );
  const storedMap = new Map(stored.map(r => [r.badge_id, r.earned_at]));
  // 4) Compute progress for locked badges so the UI can show "7/10 ..."
  // Pull the counters once and key them by badge_id.
  const progress = await _computeBadgeProgress(userId);
  const badges = BADGE_CATALOG.map(b => {
    const earned_at = storedMap.get(b.id) || null;
    const p = progress[b.id] || null;
    return { ...b, earned: !!earned_at, earned_at, progress: p };
  });
  return { badges, earned: badges.filter(b => b.earned).length, total: badges.length };
}

// Per-badge progress for the achievements page UI. Returns
// { current, target } for any badge with a measurable counter; null
// when the badge is binary (e.g. "first quiz") or too dynamic
// (multi_subject).
async function _computeBadgeProgress(userId) {
  const r = await q(
    `select
       (select count(*)::int from quiz_attempts where user_id = $1) as attempts,
       (select count(*)::int from quiz_attempts where user_id = $1 and passed) as passes,
       (select count(*)::int from quiz_attempts where user_id = $1 and passed and score = total) as perfect,
       (select count(*)::int from activity_log where user_id = $1 and kind = 'lesson_started') as lessons,
       (select count(*)::int from activity_log where user_id = $1 and kind = 'hint_used') as hints,
       (select count(*)::int from user_pod_attempts where user_id = $1 and correct) as pods,
       (select count(*)::int from photo_solutions where user_id = $1) as photos`,
    [userId]
  );
  const c = r[0] || {};
  const streaks = await getUserStreaks(userId);
  return {
    first_quiz:    { current: Math.min(c.attempts || 0, 1), target: 1 },
    first_pass:    { current: Math.min(c.passes || 0, 1), target: 1 },
    pass_10:       { current: c.passes || 0, target: 10 },
    pass_50:       { current: c.passes || 0, target: 50 },
    pass_100:      { current: c.passes || 0, target: 100 },
    perfect_5:     { current: c.perfect || 0, target: 5 },
    streak_3:      { current: streaks.longest_streak || 0, target: 3 },
    streak_7:      { current: streaks.longest_streak || 0, target: 7 },
    streak_30:     { current: streaks.longest_streak || 0, target: 30 },
    hint_user:     { current: c.hints || 0, target: 5 },
    lesson_5:      { current: c.lessons || 0, target: 5 },
    pod_5:         { current: c.pods || 0, target: 5 },
    photo_1:       { current: Math.min(c.photos || 0, 1), target: 1 },
    photo_10:      { current: c.photos || 0, target: 10 },
    photo_50:      { current: c.photos || 0, target: 50 },
  };
}

// Roll-up of point totals for the achievements / leaderboard header.
async function getMyPointsSummary(userId) {
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const iso = (d) => d.toISOString().slice(0, 10);
  const todayISO = iso(today);
  const weekStart = new Date(today); weekStart.setUTCDate(today.getUTCDate() - 6);
  const monthStart = new Date(today); monthStart.setUTCDate(today.getUTCDate() - 29);
  const rows = await q(
    `select
       coalesce(sum(case when day = $2 then points else 0 end), 0)::int as today,
       coalesce(sum(case when day >= $3 then points else 0 end), 0)::int as week,
       coalesce(sum(case when day >= $4 then points else 0 end), 0)::int as month,
       coalesce(sum(points), 0)::int as all_time
     from user_points_daily where user_id = $1`,
    [userId, todayISO, iso(weekStart), iso(monthStart)]
  );
  return rows[0] || { today: 0, week: 0, month: 0, all_time: 0 };
}

// ---------- Points (gamification) ----------
async function awardPoints(userId, amount) {
  if (!userId || !amount) return;
  await q(
    `insert into user_points_daily (user_id, day, points, updated_at)
     values ($1, current_date, $2, now())
     on conflict (user_id, day)
     do update set points = user_points_daily.points + excluded.points, updated_at = now()`,
    [userId, amount]
  );
}

async function getMyPoints(userId, fromDate, toDate) {
  const rows = await q(
    `select coalesce(sum(points), 0)::int as points
     from user_points_daily where user_id = $1 and day >= $2::date and day <= $3::date`,
    [userId, fromDate, toDate]
  );
  return (rows[0] && rows[0].points) || 0;
}

async function getLeaderboard(fromDate, toDate, limit) {
  limit = Math.min(Math.max(parseInt(limit, 10) || 25, 1), 100);
  // Top users + display name (first part of email before @ if no display).
  const rows = await q(
    `select p.user_id, sum(p.points)::int as points,
            u.email,
            coalesce(sp.display_name, pp.display_name, split_part(u.email, '@', 1)) as display_name
     from user_points_daily p
     join users u on u.id = p.user_id
     left join student_profiles sp on sp.user_id = p.user_id
     left join parent_profiles  pp on pp.user_id = p.user_id
     where p.day >= $1::date and p.day <= $2::date
     group by p.user_id, u.email, sp.display_name, pp.display_name
     having sum(p.points) > 0
     order by sum(p.points) desc, max(p.updated_at) asc
     limit $3`,
    [fromDate, toDate, limit]
  );
  return rows;
}

async function getMyLeaderboardRank(userId, fromDate, toDate) {
  // Compute the user's rank by counting how many users have more points.
  const myRow = await q(
    `select coalesce(sum(points), 0)::int as points
     from user_points_daily where user_id = $1 and day >= $2::date and day <= $3::date`,
    [userId, fromDate, toDate]
  );
  const myPoints = (myRow[0] && myRow[0].points) || 0;
  if (myPoints === 0) return { rank: null, points: 0, total: 0 };
  const aboveRow = await q(
    `with totals as (
       select user_id, sum(points)::int as points
       from user_points_daily
       where day >= $1::date and day <= $2::date
       group by user_id
     )
     select count(*)::int + 1 as rank,
            (select count(*) from totals where points > 0)::int as total
     from totals where points > $3`,
    [fromDate, toDate, myPoints]
  );
  return { rank: aboveRow[0].rank, points: myPoints, total: aboveRow[0].total };
}

// ---------- Problem of the Day ----------
async function getOrCreatePOD(dateISO) {
  const rows = await q(
    `select * from problem_of_the_day where pod_date = $1::date limit 1`,
    [dateISO]
  );
  return rows[0] || null;
}

async function savePOD(pod) {
  await q(
    `insert into problem_of_the_day
       (pod_date, question_text, question_type, correct_answer, solution, difficulty, source_course_id, source_book_id, source_section_idx, subject)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     on conflict (pod_date) do nothing`,
    [pod.pod_date, pod.question_text, pod.question_type || 'regular', pod.correct_answer,
     pod.solution || null, pod.difficulty || 'medium', pod.source_course_id || null,
     pod.source_book_id || null, pod.source_section_idx || null, pod.subject || 'math']
  );
}

async function getMyPODAttempt(userId, dateISO) {
  const rows = await q(
    `select user_answer, correct, attempted_at
     from user_pod_attempts where user_id = $1 and pod_date = $2::date limit 1`,
    [userId, dateISO]
  );
  return rows[0] || null;
}

async function recordPODAttempt(userId, dateISO, userAnswer, correct) {
  await q(
    `insert into user_pod_attempts (user_id, pod_date, user_answer, correct, attempted_at)
     values ($1, $2::date, $3, $4, now())
     on conflict (user_id, pod_date)
     do update set user_answer = excluded.user_answer, correct = excluded.correct, attempted_at = now()`,
    [userId, dateISO, userAnswer, correct]
  );
}

async function getPODStats(dateISO) {
  const rows = await q(
    `select count(*)::int as total, count(*) filter (where correct = true)::int as solved
     from user_pod_attempts where pod_date = $1::date`,
    [dateISO]
  );
  return rows[0] || { total: 0, solved: 0 };
}

// ---------- Personalised POD (per-user pick) ----------
// Self-heal: if user_pod_picks doesn't exist (older deployment without
// migration), create it on first access. Idempotent.
let _picksTableEnsured = false;
async function _ensureUserPODPicksTable() {
  if (_picksTableEnsured) return;
  await q(`
    create table if not exists user_pod_picks (
      user_id uuid not null references users (id) on delete cascade,
      pod_date date not null,
      question_text text not null,
      question_type text not null default 'regular',
      correct_answer text not null,
      solution text,
      subject text not null default 'math',
      difficulty text default 'medium',
      source_course_id text,
      source_book_id text,
      source_section_idx integer,
      created_at timestamptz not null default now(),
      primary key (user_id, pod_date)
    )
  `);
  await q(`create index if not exists idx_user_pod_picks_user on user_pod_picks (user_id, pod_date desc)`);
  _picksTableEnsured = true;
}

async function getUserPODPick(userId, dateISO) {
  await _ensureUserPODPicksTable();
  const rows = await q(
    `select pod_date, question_text, question_type, correct_answer, solution,
            subject, difficulty, source_course_id, source_book_id, source_section_idx
     from user_pod_picks where user_id = $1 and pod_date = $2::date`,
    [userId, dateISO]
  );
  return rows[0] || null;
}

async function saveUserPODPick(userId, dateISO, pick) {
  await _ensureUserPODPicksTable();
  await q(
    `insert into user_pod_picks
       (user_id, pod_date, question_text, question_type, correct_answer, solution,
        subject, difficulty, source_course_id, source_book_id, source_section_idx)
     values ($1, $2::date, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     on conflict (user_id, pod_date) do nothing`,
    [userId, dateISO, pick.question_text, pick.question_type || 'regular', pick.correct_answer,
     pick.solution || null, pick.subject || 'math', pick.difficulty || 'medium',
     pick.source_course_id || null, pick.source_book_id || null, pick.source_section_idx ?? null]
  );
}

// ---------- User favorites (legacy course + book ids) ----------
async function listFavorites(userId) {
  return q(
    `select course_id, book_id, created_at
     from user_favorites
     where user_id = $1
     order by created_at desc`,
    [userId]
  );
}

async function addFavorite(userId, courseId, bookId) {
  await q(
    `insert into user_favorites (user_id, course_id, book_id)
     values ($1, $2, $3)
     on conflict (user_id, course_id, book_id) do nothing`,
    [userId, courseId, bookId]
  );
}

async function removeFavorite(userId, courseId, bookId) {
  await q(
    `delete from user_favorites
     where user_id = $1 and course_id = $2 and book_id = $3`,
    [userId, courseId, bookId]
  );
}

// ---------- School districts ----------

function normalizeDistrict(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Fuzzy autocomplete. Caller passes the partial string the user has typed
// and (optionally) a 2-letter state postal code. We do prefix matching
// first (cheapest, most relevant), then substring matching, capped at
// `limit`. State filtering is applied when provided; otherwise we
// search across all 50 states.
async function searchSchoolDistricts(query, stateCode, limit) {
  const norm = normalizeDistrict(query);
  if (norm.length < 2) return [];
  const lim = Math.min(Math.max(parseInt(limit, 10) || 12, 1), 25);
  const params = [`${norm}%`, `%${norm}%`];
  let stateClause = '';
  if (typeof stateCode === 'string' && /^[A-Za-z]{2}$/.test(stateCode)) {
    params.push(stateCode.toUpperCase());
    stateClause = `and state_code = $${params.length}`;
  }
  params.push(lim);
  // Two-stage ranking: prefix matches first (rank 1), other substring
  // matches second (rank 2). Within each rank, prefer rows with a real
  // user_count (i.e. some user has picked this district before).
  const rows = await q(
    `select id, state_code, district_name, source, user_count,
            case when normalized_name like $1 then 1 else 2 end as rank
       from school_districts
      where (normalized_name like $1 or normalized_name like $2)
            ${stateClause}
      order by rank asc, user_count desc, district_name asc
      limit $${params.length}`,
    params,
  );
  return rows;
}

// When a user types a district that doesn't match any seed row, save it
// so the next person typing the same name sees a suggestion. State
// is derived from the user's country/state field; for now we only do
// this for US users and tag the row with a placeholder state code if
// we can't determine the state. The user_count column counts how many
// distinct users have referenced this district.
async function recordUserDistrict(districtName, user) {
  const norm = normalizeDistrict(districtName);
  if (norm.length < 3) return null;
  // The user's state_code (e.g. "CA") drives which state we save this
  // user-entered district under. The signup form requires a state when
  // country = United States, so this should always be set for US users.
  const stateCode = (user && typeof user.state_code === 'string' && /^[A-Za-z]{2}$/.test(user.state_code))
    ? user.state_code.toUpperCase()
    : 'XX';
  await q(
    `insert into school_districts (state_code, district_name, normalized_name, source, user_count)
     values ($1, $2, $3, 'user', 1)
     on conflict (state_code, normalized_name)
       do update set user_count = school_districts.user_count + 1`,
    [stateCode, districtName.trim().slice(0, 200), norm],
  );
  return true;
}

// ---------- PhotoAtrium ----------

const ALLOWED_PHOTO_SUBJECTS = new Set(['algebra', 'geometry', 'calculus', 'arithmetic', 'trigonometry', 'statistics', 'precalculus', 'linear_algebra', 'differential_equations', 'prealgebra', 'other']);

async function savePhotoSolve(userId, {
  thumbnailData, detectedProblem, solutionContent, subject, model,
}) {
  const subj = ALLOWED_PHOTO_SUBJECTS.has(subject) ? subject : 'other';
  const thumb = (typeof thumbnailData === 'string' && thumbnailData.length < 200000)
    ? thumbnailData : null;
  const problem = String(detectedProblem || '').slice(0, 4000);
  const solution = String(solutionContent || '').slice(0, 80000);
  const rows = await q(
    `insert into photo_solutions (user_id, thumbnail_data, detected_problem, solution_content, subject, model)
     values ($1, $2, $3, $4, $5, $6)
     returning id, user_id, thumbnail_data, detected_problem, solution_content, subject, model, created_at`,
    [userId, thumb, problem, solution, subj, model || null],
  );
  return rows[0];
}

async function listPhotoSolves(userId, limit) {
  const lim = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200);
  return q(
    `select id, thumbnail_data, detected_problem, subject, model, created_at,
            substring(solution_content from 1 for 200) as preview
       from photo_solutions
      where user_id = $1
      order by created_at desc
      limit $2`,
    [userId, lim],
  );
}

async function getPhotoSolve(userId, id) {
  const rows = await q(
    `select id, user_id, thumbnail_data, detected_problem, solution_content, subject, model, created_at
       from photo_solutions where id = $1 and user_id = $2 limit 1`,
    [id, userId],
  );
  return rows[0] || null;
}

async function deletePhotoSolve(userId, id) {
  const rows = await q(
    `delete from photo_solutions where id = $1 and user_id = $2 returning id`,
    [id, userId],
  );
  return rows.length > 0;
}

async function countPhotoSolves(userId) {
  const rows = await q(
    `select count(*)::int as n from photo_solutions where user_id = $1`,
    [userId],
  );
  return rows[0] ? rows[0].n : 0;
}

// ---------- Self-serve account deletion ----------

// Permanently deletes the user and all data that references them. Most
// child tables have ON DELETE CASCADE so a single DELETE from users
// takes everything with it. The one exception is
// parent_student_links.initiated_by_user_id which is plain RESTRICT
// (no cascade), but in practice the user is always either the parent
// or the student on every link they initiated, so the cascade from
// those columns deletes the row before the initiated_by FK fires.
// We still nullify orphaned initiator rows just in case the data
// got into an unexpected shape.
async function deleteUserAccount(userId) {
  // Belt-and-braces: clear out any link rows that reference this user
  // as initiator but where the user is not parent/student (shouldn't
  // happen, but if it does the cascade can't fix it).
  await q(
    `delete from parent_student_links
        where initiated_by_user_id = $1
          and parent_user_id <> $1
          and student_user_id <> $1`,
    [userId],
  );
  // Active sessions get killed via the FK cascade on sessions.user_id,
  // but make it explicit so the user is logged out everywhere
  // immediately.
  await q('delete from sessions where user_id = $1', [userId]);
  // ai_usage keeps cost rows for billing (FK is "on delete set null"), so
  // scrub the copied email before the user row goes.
  await q('update ai_usage set user_email = null where user_id = $1', [userId]);
  // Now the main delete. CASCADE on every child FK does the rest.
  const rows = await q('delete from users where id = $1 returning id', [userId]);
  return rows.length > 0;
}

// ---------- Parental consent (COPPA) ----------

// A parent signs the consent notice for an under-13 student. Activates the
// link (the child's side is satisfied: they gave the parent their code),
// records who signed what and when, and unlocks the child's account.
async function recordParentalConsent(parentUserId, studentUserId, { signerName, noticeVersion, ip, userAgent }) {
  const parent = await getUser(parentUserId);
  const student = await getUser(studentUserId);
  if (!parent || parent.role !== 'parent') return { ok: false, reason: 'not-parent' };
  if (!student || student.role !== 'student') return { ok: false, reason: 'not-found' };
  const link = (await q(
    `select id, status, initiated_by_user_id from parent_student_links where parent_user_id = $1 and student_user_id = $2 limit 1`,
    [parentUserId, studentUserId],
  ))[0];
  if (!link || link.status === 'rejected') return { ok: false, reason: 'not-linked' };
  // The child must have chosen this parent: either the child approved the
  // link, or the child started it. A link the parent started from a code
  // alone (codes get shared) waits for the child to confirm on their screen.
  const childConfirmed = link.status === 'active' || link.initiated_by_user_id === studentUserId;
  await q(
    `insert into parental_consents (parent_user_id, student_user_id, signer_name, notice_version, ip, user_agent)
     values ($1, $2, $3, $4, $5, $6)`,
    [parentUserId, studentUserId, String(signerName).slice(0, 200), String(noticeVersion).slice(0, 40),
      ip ? String(ip).slice(0, 64) : null, userAgent ? String(userAgent).slice(0, 300) : null],
  );
  if (!childConfirmed) return { ok: true, awaitingChild: true };
  await q(
    `update parent_student_links set status = 'active', confirmed_at = coalesce(confirmed_at, now()) where id = $1`,
    [link.id],
  );
  const updated = await grantConsent(studentUserId);
  return { ok: true, student: updated };
}

async function listParentalConsents(studentUserId) {
  return q(
    `select id, parent_user_id, signer_name, notice_version, created_at, revoked_at
       from parental_consents where student_user_id = $1 order by created_at desc`,
    [studentUserId],
  );
}

// Parent withdraws consent: mark the record revoked, then delete the child's
// account and everything attached to it (FK cascades).
async function revokeParentalConsent(parentUserId, studentUserId) {
  const link = (await q(
    `select l.id from parent_student_links l join users s on s.id = l.student_user_id
      where l.parent_user_id = $1 and l.student_user_id = $2 and l.status = 'active' and s.consent_required
      limit 1`,
    [parentUserId, studentUserId],
  ))[0];
  if (!link) return { ok: false, reason: 'not-allowed' };
  await q(
    `update parental_consents set revoked_at = now()
      where student_user_id = $1 and revoked_at is null`,
    [studentUserId],
  );
  const deleted = await deleteUserAccount(studentUserId);
  return { ok: deleted };
}

// Everything stored about one user, for "download my data" requests.
const EXPORT_TABLES = [
  'student_profiles', 'parent_profiles', 'progress', 'quiz_attempts', 'activity_log',
  'section_mastery', 'study_plans', 'user_favorites', 'user_achievements',
  'user_time_tracking', 'user_points_daily', 'user_pod_attempts', 'user_pod_picks',
  'behavior_events', 'behavior_signals', 'photo_solutions', 'ai_usage',
];
async function exportUserData(userId) {
  const user = await getUser(userId);
  if (!user) return null;
  const out = { exported_at: new Date().toISOString(), account: user, tables: {} };
  for (const t of EXPORT_TABLES) {
    try {
      out.tables[t] = await q(`select * from ${t} where user_id = $1`, [userId]);
    } catch (_e) {
      out.tables[t] = { error: 'unavailable' };
    }
  }
  out.links = await q(
    `select id, parent_user_id, student_user_id, status, created_at, confirmed_at
       from parent_student_links where parent_user_id = $1 or student_user_id = $1`,
    [userId],
  );
  out.parental_consents = await q(
    `select signer_name, notice_version, created_at, revoked_at
       from parental_consents where student_user_id = $1 or parent_user_id = $1`,
    [userId],
  );
  return out;
}

// ---------- Maintenance ----------
// Retention schedule. Published in the Privacy Policy (section 6); keep the
// two in sync. Every step is independent so one failure can't block the rest.
const RETENTION = {
  unconsentedChildDays: 14,     // under-13 sign-ups with no parental consent
  pendingLinkDays: 30,          // link invitations nobody answered
  behaviorEventDays: 90,        // raw click/timing events
  behaviorSignalDays: 365,      // derived signals (rushing, struggling…)
  photoThumbnailDays: 30,       // Snap & Solve image thumbnails
  photoSolutionDays: 365,       // Snap & Solve transcriptions + solutions
  aiUsageEmailDays: 90,         // email copied onto AI cost records
  aiUsageDays: 730,             // AI cost records (needed for billing)
  activityLogDays: 730,         // activity timeline
  inactiveAccountDays: 730,     // accounts with no sign-in or activity
};

async function purgeExpiredData() {
  const R = RETENTION;
  const steps = [
    ['unconsented_children', `delete from users where role = 'student' and consent_required
        and consent_granted_at is null and created_at < now() - interval '${R.unconsentedChildDays} days'`],
    ['pending_links', `delete from parent_student_links where status in ('pending','rejected')
        and created_at < now() - interval '${R.pendingLinkDays} days'`],
    ['behavior_events', `delete from behavior_events where created_at < now() - interval '${R.behaviorEventDays} days'`],
    ['behavior_signals', `delete from behavior_signals where created_at < now() - interval '${R.behaviorSignalDays} days'`],
    ['photo_thumbnails', `update photo_solutions set thumbnail_data = null where thumbnail_data is not null
        and created_at < now() - interval '${R.photoThumbnailDays} days'`],
    ['photo_solutions', `delete from photo_solutions where created_at < now() - interval '${R.photoSolutionDays} days'`],
    ['ai_usage_email', `update ai_usage set user_email = null where user_email is not null
        and created_at < now() - interval '${R.aiUsageEmailDays} days'`],
    ['ai_usage', `delete from ai_usage where created_at < now() - interval '${R.aiUsageDays} days'`],
    ['activity_log', `delete from activity_log where created_at < now() - interval '${R.activityLogDays} days'`],
    ['inactive_accounts', `delete from users u where not coalesce(u.is_admin, false)
        and u.created_at < now() - interval '${R.inactiveAccountDays} days'
        and coalesce(u.subscription_status, '') not in ('active', 'trialing', 'past_due')
        and not exists (select 1 from sessions s where s.user_id = u.id and s.created_at > now() - interval '${R.inactiveAccountDays} days')
        and not exists (select 1 from activity_log a where a.user_id = u.id and a.created_at > now() - interval '${R.inactiveAccountDays} days')`],
  ];
  const counts = {};
  for (const [name, sql] of steps) {
    try {
      const r = await pool.query(sql);
      counts[name] = r.rowCount || 0;
    } catch (e) {
      console.warn(`retention step ${name} failed:`, e.message);
    }
  }
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  if (total) console.log('retention purge:', JSON.stringify(counts));
  return counts;
}

async function cleanup() {
  await q('delete from verification_codes where expires_at < now() or used = true');
  await q('delete from sessions where expires_at < now()');
  await purgeExpiredData();
}

// ---------- Student mastery tracking ----------

async function updateSectionMastery(userId, attempt) {
  const {
    courseId, bookId, sectionIdx, sectionKind = 'section',
    score, total, passed, duration = null,
  } = attempt;
  const dur = typeof duration === 'number' ? duration : 0;
  await q(
    `insert into section_mastery (
       user_id, course_id, book_id, section_idx, section_kind,
       attempts, passes, total_score, total_possible,
       avg_score, mastery_level, streak, longest_streak,
       total_time_seconds, first_attempt_at, last_attempt_at, updated_at
     ) values (
       $1, $2, $3, $4, $5,
       1, case when $8 then 1 else 0 end, $6, $7,
       case when $7 > 0 then round($6::numeric / $7 * 100, 2) else 0 end,
       case
         when $7 > 0 and round($6::numeric / $7 * 100, 2) >= 90 and $8 then 'proficient'
         when $7 > 0 and round($6::numeric / $7 * 100, 2) >= 70 then 'proficient'
         when $7 > 0 and round($6::numeric / $7 * 100, 2) >= 40 then 'developing'
         else 'developing'
       end,
       case when $8 then 1 else 0 end,
       case when $8 then 1 else 0 end,
       $9, now(), now(), now()
     )
     on conflict (user_id, course_id, book_id, section_idx, section_kind)
     do update set
       attempts       = section_mastery.attempts + 1,
       passes         = section_mastery.passes + case when $8 then 1 else 0 end,
       total_score    = section_mastery.total_score + $6,
       total_possible = section_mastery.total_possible + $7,
       avg_score      = case when (section_mastery.total_possible + $7) > 0
                          then round((section_mastery.total_score + $6)::numeric
                                     / (section_mastery.total_possible + $7) * 100, 2)
                          else 0 end,
       streak         = case when $8 then section_mastery.streak + 1 else 0 end,
       longest_streak = greatest(
                          section_mastery.longest_streak,
                          case when $8 then section_mastery.streak + 1 else section_mastery.longest_streak end
                        ),
       total_time_seconds = section_mastery.total_time_seconds + $9,
       mastery_level  = case
         when (section_mastery.total_possible + $7) > 0
              and round((section_mastery.total_score + $6)::numeric
                        / (section_mastery.total_possible + $7) * 100, 2) >= 90
              and (section_mastery.passes + case when $8 then 1 else 0 end) >= 2
           then 'mastered'
         when (section_mastery.total_possible + $7) > 0
              and round((section_mastery.total_score + $6)::numeric
                        / (section_mastery.total_possible + $7) * 100, 2) >= 70
           then 'proficient'
         when (section_mastery.total_possible + $7) > 0
              and round((section_mastery.total_score + $6)::numeric
                        / (section_mastery.total_possible + $7) * 100, 2) >= 40
           then 'developing'
         when (section_mastery.attempts + 1) >= 2
              and (section_mastery.total_possible + $7) > 0
              and round((section_mastery.total_score + $6)::numeric
                        / (section_mastery.total_possible + $7) * 100, 2) < 40
           then 'struggling'
         else 'developing'
       end,
       last_attempt_at = now(),
       updated_at      = now()`,
    [userId, courseId, bookId, sectionIdx, sectionKind, score, total, passed, dur],
  );
}

async function getStudentInsights(userId) {
  // 1. All section mastery rows for this user
  const mastery = await q(
    `select course_id, book_id, section_idx, section_kind,
            attempts, passes, total_score, total_possible, avg_score,
            mastery_level, streak, longest_streak, total_time_seconds,
            hints_used, first_attempt_at, last_attempt_at
     from section_mastery where user_id = $1`,
    [userId],
  );

  // 2. Recent quiz attempts for trend analysis
  const recent20 = await q(
    `select score, total, passed, completed_at
     from quiz_attempts where user_id = $1
     order by completed_at desc limit 20`,
    [userId],
  );

  // 3. Hint usage from activity log
  const [{ hint_count: totalHintsUsed }] = await q(
    `select count(*)::int as hint_count
     from activity_log where user_id = $1 and kind = 'hint_used'`,
    [userId],
  );

  // Strengths: proficient or mastered, sorted by avg_score desc
  const strengths = mastery
    .filter(r => r.mastery_level === 'proficient' || r.mastery_level === 'mastered')
    .sort((a, b) => Number(b.avg_score) - Number(a.avg_score));

  // Weaknesses: struggling or developing, sorted by avg_score asc
  const weaknesses = mastery
    .filter(r => r.mastery_level === 'struggling' || r.mastery_level === 'developing')
    .sort((a, b) => Number(a.avg_score) - Number(b.avg_score));

  // Overview
  const totalAttempts = mastery.reduce((s, r) => s + r.attempts, 0);
  const totalPasses = mastery.reduce((s, r) => s + r.passes, 0);
  const totalScore = mastery.reduce((s, r) => s + r.total_score, 0);
  const totalPossible = mastery.reduce((s, r) => s + r.total_possible, 0);
  const overallAccuracy = totalPossible > 0 ? Math.round(totalScore / totalPossible * 10000) / 100 : 0;
  const totalTimeSec = mastery.reduce((s, r) => s + r.total_time_seconds, 0);
  const totalTimeMinutes = Math.round(totalTimeSec / 60 * 10) / 10;
  const avgTimePerQuiz = totalAttempts > 0 ? Math.round(totalTimeSec / totalAttempts) : 0;
  const coursesActive = new Set(mastery.map(r => r.course_id)).size;
  const sectionsAttempted = mastery.filter(r => r.attempts > 0).length;
  const sectionsMastered = mastery.filter(r => r.mastery_level === 'mastered').length;

  // Recent trend: compare last 10 vs previous 10
  const last10 = recent20.slice(0, 10);
  const prev10 = recent20.slice(10, 20);
  function accuracy(rows) {
    const t = rows.reduce((s, r) => s + r.total, 0);
    const sc = rows.reduce((s, r) => s + r.score, 0);
    return t > 0 ? sc / t : 0;
  }
  let recentTrend = 'steady';
  if (last10.length >= 3 && prev10.length >= 3) {
    const diff = accuracy(last10) - accuracy(prev10);
    if (diff > 0.05) recentTrend = 'improving';
    else if (diff < -0.05) recentTrend = 'declining';
  }

  // Top courses: courses with most mastered sections
  const courseMap = {};
  for (const r of mastery) {
    if (!courseMap[r.course_id]) courseMap[r.course_id] = { courseId: r.course_id, mastered: 0, total: 0 };
    courseMap[r.course_id].total++;
    if (r.mastery_level === 'mastered') courseMap[r.course_id].mastered++;
  }
  const topCourses = Object.values(courseMap)
    .sort((a, b) => b.mastered - a.mastered)
    .slice(0, 5);

  // Struggling sections: lowest mastery + most attempts
  const strugglingSections = mastery
    .filter(r => r.mastery_level === 'struggling')
    .sort((a, b) => Number(a.avg_score) - Number(b.avg_score) || b.attempts - a.attempts)
    .slice(0, 10);

  // Suggested next: developing first, then untouched sections in active courses
  const developing = mastery
    .filter(r => r.mastery_level === 'developing')
    .sort((a, b) => Number(a.avg_score) - Number(b.avg_score));
  const notStarted = mastery
    .filter(r => r.mastery_level === 'not_started');
  const suggestedNext = [...developing, ...notStarted].slice(0, 10);

  return {
    strengths,
    weaknesses,
    overview: {
      totalAttempts, totalPasses, overallAccuracy,
      totalTimeMinutes, avgTimePerQuiz,
      coursesActive, sectionsAttempted, sectionsMastered, totalHintsUsed,
    },
    recentTrend,
    topCourses,
    strugglingSections,
    suggestedNext,
  };
}

async function getAdaptiveDifficulty(userId, courseId, bookId, sectionIdx) {
  // Section-specific mastery
  const sectionRows = await q(
    `select avg_score, attempts, streak, mastery_level
     from section_mastery
     where user_id = $1 and course_id = $2 and book_id = $3 and section_idx = $4`,
    [userId, courseId, bookId, sectionIdx],
  );
  // Overall course mastery
  const courseRows = await q(
    `select avg(avg_score)::numeric(5,2) as course_avg,
            count(*)::int as sections,
            count(*) filter (where mastery_level = 'mastered')::int as mastered
     from section_mastery
     where user_id = $1 and course_id = $2`,
    [userId, courseId],
  );

  const section = sectionRows[0] || null;
  const course = courseRows[0] || { course_avg: 0, sections: 0, mastered: 0 };
  const courseAvg = Number(course.course_avg) || 0;

  if (!section || section.attempts === 0) {
    // No data for this section — use course average
    if (courseAvg >= 80) return { level: 'harder', reason: 'Strong overall course performance' };
    if (courseAvg < 40 && course.sections > 0) return { level: 'easier', reason: 'Course average is low' };
    return { level: 'normal', reason: 'No prior attempts for this section' };
  }

  const avg = Number(section.avg_score);
  if (avg >= 90 && section.streak >= 2) {
    return { level: 'harder', reason: 'Consistently high scores with a streak' };
  }
  if (avg >= 80) {
    return { level: 'harder', reason: 'High average score on this section' };
  }
  if (avg < 40 && section.attempts >= 2) {
    return { level: 'easier', reason: 'Struggling after multiple attempts' };
  }
  if (section.mastery_level === 'struggling') {
    return { level: 'easier', reason: 'Section mastery level is struggling' };
  }
  return { level: 'normal', reason: 'Moderate performance on this section' };
}

async function incrementHintUsage(userId, courseId, bookId, sectionIdx, sectionKind = 'section') {
  await q(
    `insert into section_mastery (
       user_id, course_id, book_id, section_idx, section_kind, hints_used
     ) values ($1, $2, $3, $4, $5, 1)
     on conflict (user_id, course_id, book_id, section_idx, section_kind)
     do update set hints_used = section_mastery.hints_used + 1, updated_at = now()`,
    [userId, courseId, bookId, sectionIdx, sectionKind],
  );
}

async function listSectionMastery(userId, courseId) {
  if (courseId) {
    return q(
      `select * from section_mastery where user_id = $1 and course_id = $2
       order by course_id, book_id, section_idx`,
      [userId, courseId],
    );
  }
  return q(
    `select * from section_mastery where user_id = $1
     order by course_id, book_id, section_idx`,
    [userId],
  );
}

// ------------------------------------------------------------------
// Behavior tracking
// ------------------------------------------------------------------

/**
 * Insert a batch of behavior events (client sends them in bursts).
 * Each event: { event_type, course_id?, book_id?, section_idx?, payload?, duration_ms? }
 */
async function insertBehaviorEvents(userId, sessionId, events) {
  if (!events || !events.length) return;
  // Build a multi-row INSERT for efficiency (batch up to 100 events)
  const batch = events.slice(0, 100);
  const values = [];
  const params = [];
  let idx = 1;
  for (const e of batch) {
    values.push(`($${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++}, $${idx++})`);
    params.push(
      userId, sessionId, e.event_type,
      e.course_id || null, e.book_id || null,
      e.section_idx != null ? e.section_idx : null,
      JSON.stringify(e.payload || {}),
      e.duration_ms != null ? e.duration_ms : null,
    );
  }
  await pool.query(
    `insert into behavior_events (user_id, session_id, event_type, course_id, book_id, section_idx, payload, duration_ms)
     values ${values.join(', ')}`,
    params,
  );
}

/**
 * Analyze a session's behavior and produce signals.
 * Called after a batch of events or on session end.
 */
async function analyzeBehaviorSession(userId, sessionId) {
  const { rows } = await pool.query(
    `select event_type, payload, duration_ms, created_at
     from behavior_events
     where user_id = $1 and session_id = $2
     order by created_at`,
    [userId, sessionId],
  );
  if (!rows.length) return [];

  const signals = [];

  // --- Rushing detection: lesson steps viewed < 3 seconds ---
  const stepViews = rows.filter(r => r.event_type === 'lesson_step_view' && r.duration_ms != null);
  const rushedSteps = stepViews.filter(r => r.duration_ms < 3000);
  if (stepViews.length >= 3 && rushedSteps.length / stepViews.length > 0.5) {
    signals.push({
      signal_type: 'rushing',
      confidence: Math.min(1, rushedSteps.length / stepViews.length),
      evidence: { rushed_steps: rushedSteps.length, total_steps: stepViews.length,
                  avg_time_ms: Math.round(stepViews.reduce((s, r) => s + r.duration_ms, 0) / stepViews.length) },
    });
  }

  // --- Struggling detection: many wrong answers, many hints ---
  const answers = rows.filter(r => r.event_type === 'quiz_answer');
  const wrong = answers.filter(r => r.payload && !r.payload.correct);
  const hints = rows.filter(r => r.event_type === 'hint_request');
  if (answers.length >= 3 && (wrong.length / answers.length > 0.6 || hints.length >= 3)) {
    signals.push({
      signal_type: 'struggling',
      confidence: Math.min(1, (wrong.length / Math.max(answers.length, 1) + hints.length * 0.1)),
      evidence: { wrong_answers: wrong.length, total_answers: answers.length, hints_used: hints.length },
    });
  }

  // --- Disengaged detection: long idle gaps, tab blurs ---
  const blurs = rows.filter(r => r.event_type === 'tab_blur');
  const totalIdleMs = blurs.reduce((s, r) => s + (r.duration_ms || 0), 0);
  if (blurs.length >= 3 || totalIdleMs > 120000) {
    signals.push({
      signal_type: 'disengaged',
      confidence: Math.min(1, (blurs.length * 0.15 + totalIdleMs / 300000)),
      evidence: { blur_count: blurs.length, total_idle_ms: totalIdleMs },
    });
  }

  // --- Focused detection: good time on steps, reading, few distractions ---
  const focusedSteps = stepViews.filter(r => r.duration_ms >= 10000 && r.duration_ms <= 180000);
  if (stepViews.length >= 3 && focusedSteps.length / stepViews.length > 0.6 && blurs.length <= 1) {
    signals.push({
      signal_type: 'focused',
      confidence: Math.min(1, focusedSteps.length / stepViews.length),
      evidence: { focused_steps: focusedSteps.length, total_steps: stepViews.length },
    });
  }

  // --- Answer change detection: indecision ---
  const changes = rows.filter(r => r.event_type === 'answer_changed');
  if (changes.length >= 3) {
    signals.push({
      signal_type: 'indecisive',
      confidence: Math.min(1, changes.length * 0.15),
      evidence: { answer_changes: changes.length },
    });
  }

  // Insert signals
  for (const sig of signals) {
    await pool.query(
      `insert into behavior_signals (user_id, session_id, signal_type, confidence, evidence)
       values ($1, $2, $3, $4, $5)`,
      [userId, sessionId, sig.signal_type, sig.confidence, JSON.stringify(sig.evidence)],
    );
  }
  return signals;
}

/**
 * Get recent behavior signals for a student (for AI prompt enrichment).
 */
async function getBehaviorSignals(userId, limit = 10) {
  const { rows } = await pool.query(
    `select signal_type, confidence, evidence, session_id, created_at
     from behavior_signals
     where user_id = $1
     order by created_at desc
     limit $2`,
    [userId, limit],
  );
  return rows;
}

/**
 * Get behavior summary for a student (for insights dashboard).
 */
async function getBehaviorSummary(userId) {
  // Aggregate event counts by type in the last 30 days
  const { rows: eventCounts } = await pool.query(
    `select event_type, count(*)::int as cnt,
            avg(duration_ms)::int as avg_duration_ms,
            sum(duration_ms)::int as total_duration_ms
     from behavior_events
     where user_id = $1 and created_at > now() - interval '30 days'
     group by event_type
     order by cnt desc`,
    [userId],
  );

  // Recent signals
  const { rows: recentSignals } = await pool.query(
    `select signal_type, count(*)::int as cnt,
            avg(confidence)::numeric(4,2) as avg_confidence
     from behavior_signals
     where user_id = $1 and created_at > now() - interval '30 days'
     group by signal_type
     order by cnt desc`,
    [userId],
  );

  // Session stats
  const { rows: [sessionStats] } = await pool.query(
    `select count(distinct session_id)::int as session_count,
            count(*)::int as total_events
     from behavior_events
     where user_id = $1 and created_at > now() - interval '30 days'`,
    [userId],
  );

  // Average lesson step time
  const { rows: [stepAvg] } = await pool.query(
    `select avg(duration_ms)::int as avg_step_time_ms,
            count(*)::int as step_count,
            count(*) filter (where duration_ms < 3000)::int as rushed_count
     from behavior_events
     where user_id = $1 and event_type = 'lesson_step_view' and duration_ms is not null
           and created_at > now() - interval '30 days'`,
    [userId],
  );

  return {
    event_counts: eventCounts,
    signals: recentSignals,
    sessions: sessionStats || { session_count: 0, total_events: 0 },
    lesson_engagement: stepAvg || { avg_step_time_ms: null, step_count: 0, rushed_count: 0 },
  };
}

module.exports = {
  backend: 'postgres',
  findUser, getUser, findUserByLinkCode, findUserIdByReferralCode, countActiveSubscribers, upsertUser, markVerified,
  updateUserProfile, grantConsent,
  recordParentalConsent, listParentalConsents, revokeParentalConsent, exportUserData, purgeExpiredData, RETENTION,
  setStripeCustomerId, findUserByStripeCustomerId, updateSubscription,
  createCode, verifyCode, clearCodes,
  createSession, getSession, deleteSession,
  getProgress, getAllProgress, setProgress,
  createLinkFromCode, approveLink, rejectLink, listPendingLinksForUser,
  listLinkedStudents, listLinkedParents, isParentOfStudent, deleteLink,
  logQuizAttempt, listQuizAttempts, listWeakSections,
  updateSectionMastery, getStudentInsights, getAdaptiveDifficulty, incrementHintUsage, listSectionMastery,
  logActivity, listActivity,
  getStudentProfile, getParentProfile, upsertStudentProfile, upsertParentProfile,
  saveStudentSurvey, markSurveySkipped,
  setParentAuthorisedReminders, markReminderSent, markDigestSent,
  listReminderCandidates, listDigestCandidates,
  recordAiUsage, listAiUsage, summariseAiUsage,
  getCachedLesson, saveCachedLesson, clearCachedLesson,
  getStudyPlan, upsertStudyPlan, deleteStudyPlan,
  adminListUsers, adminStats, adminRecentActivity,
  adminUserDetail, adminUpdateUser, adminDeleteUser,
  adminQuizAnalytics, adminCostChart, adminListSessions, adminRevokeSession,
  adminAllLinks, adminLessonStats,
  listCurriculumSubjects, listCurriculumCourses, getCurriculumCourseFull,
  listFavorites, addFavorite, removeFavorite,
  getCurriculumQuiz, saveCurriculumQuiz,
  recordHeartbeat, getActivitySummary, getActivitySummaryAll,
  getUserStreaks, getUserAchievements,
  awardPoints, getMyPoints, getMyPointsSummary, getLeaderboard, getMyLeaderboardRank,
  getOrCreatePOD, savePOD, getMyPODAttempt, recordPODAttempt, getPODStats,
  getUserPODPick, saveUserPODPick,
  searchSchoolDistricts, recordUserDistrict,
  savePhotoSolve, listPhotoSolves, getPhotoSolve, deletePhotoSolve, countPhotoSolves,
  deleteUserAccount,
  insertBehaviorEvents, analyzeBehaviorSession, getBehaviorSignals, getBehaviorSummary,
  cleanup,
  // Internals exposed for the migration tool and (rarely) tests.
  _pool: pool,
  _consentRequiredForAge: consentRequiredForAge,
  _newLinkCode: newLinkCode,
  _normaliseLinkCode: normaliseLinkCode,
  _isValidCountry: isValidCountry,
};
