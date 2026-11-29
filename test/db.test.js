// Tests for db.js. Uses a temp DB_PATH so the real ./data.json is never touched.
//
// DATABASE_URL must be unset (it's overridden below in case the developer has
// it in their shell), so db.js picks the JSON-file backend. All tests in this
// file share state, so each one uses a unique email to stay independent.

const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');

delete process.env.DATABASE_URL;
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atrium-db-'));
process.env.DB_PATH = path.join(tmpDir, 'data.json');

const db = require('../db');

test.after(() => {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('upsertUser creates a new student by default', async () => {
  const u = await db.upsertUser('alice@example.com');
  assert.equal(u.email, 'alice@example.com');
  assert.equal(u.verified, false);
  assert.equal(u.role, 'student');
  assert.ok(u.id, 'user should have an id');
});

test('upsertUser accepts and persists a parent role on creation', async () => {
  const u = await db.upsertUser('parent1@example.com', 'parent');
  assert.equal(u.role, 'parent');
  const again = await db.upsertUser('parent1@example.com', 'student');
  assert.equal(again.role, 'parent', 'role should not change on subsequent signup attempts');
});

test('upsertUser returns the same user on case-insensitive lookup', async () => {
  const u1 = await db.upsertUser('bob@example.com');
  const u2 = await db.upsertUser('BOB@example.com');
  assert.equal(u1.id, u2.id);
});

test('createCode produces a 6-digit numeric code', async () => {
  await db.upsertUser('carol@example.com');
  const code = await db.createCode('carol@example.com');
  assert.match(code, /^\d{6}$/);
});

test('verifyCode succeeds with the right code, exactly once', async () => {
  await db.upsertUser('dave@example.com');
  const code = await db.createCode('dave@example.com');
  assert.deepEqual(await db.verifyCode('dave@example.com', code), { ok: true });
  const second = await db.verifyCode('dave@example.com', code);
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'used');
});

test('verifyCode rejects wrong codes as invalid', async () => {
  await db.upsertUser('eve@example.com');
  await db.createCode('eve@example.com');
  const result = await db.verifyCode('eve@example.com', '000000');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'invalid');
});

test('createCode invalidates the previous code for the same email', async () => {
  await db.upsertUser('frank@example.com');
  const code1 = await db.createCode('frank@example.com');
  const code2 = await db.createCode('frank@example.com');
  if (code1 === code2) return; // skip on rare collision
  assert.equal((await db.verifyCode('frank@example.com', code1)).ok, false);
  assert.equal((await db.verifyCode('frank@example.com', code2)).ok, true);
});

test('createSession produces a 64-char hex token that getSession resolves', async () => {
  const u = await db.upsertUser('gina@example.com');
  const token = await db.createSession(u.id);
  assert.match(token, /^[0-9a-f]{64}$/);
  const session = await db.getSession(token);
  assert.equal(session.userId, u.id);
});

test('deleteSession makes getSession return null', async () => {
  const u = await db.upsertUser('hank@example.com');
  const token = await db.createSession(u.id);
  await db.deleteSession(token);
  assert.equal(await db.getSession(token), null);
});

test('getSession returns null for unknown / empty tokens', async () => {
  assert.equal(await db.getSession(null), null);
  assert.equal(await db.getSession(''), null);
  assert.equal(await db.getSession('not-a-real-token'), null);
});

test('setProgress and getAllProgress round-trip per-user', async () => {
  const u = await db.upsertUser('iris@example.com');
  await db.setProgress(u.id, 'algebra:b1:s0', { passed: true, score: 5 });
  await db.setProgress(u.id, 'algebra:b1:s1', { passed: false });
  const all = await db.getAllProgress(u.id);
  assert.deepEqual(all['algebra:b1:s0'], { passed: true, score: 5 });
  assert.deepEqual(all['algebra:b1:s1'], { passed: false });
  assert.ok(typeof all.__updatedAt === 'number');
});

test('getAllProgress returns {} for a user with no progress', async () => {
  const u = await db.upsertUser('jane@example.com');
  assert.deepEqual(await db.getAllProgress(u.id), {});
});

test('markVerified flips the verified flag', async () => {
  const u = await db.upsertUser('kyle@example.com');
  assert.equal(u.verified, false);
  await db.markVerified(u.id);
  const after = await db.getUser(u.id);
  assert.equal(after.verified, true);
});

test('the active db backend is jsonfile (DATABASE_URL is unset for tests)', () => {
  assert.equal(db.backend, 'jsonfile');
});

// ---------- Linking ----------

test('every new user gets a unique 8-char link_code', async () => {
  const a = await db.upsertUser('linktest1@example.com');
  const b = await db.upsertUser('linktest2@example.com');
  assert.match(a.link_code, /^[A-HJ-NP-Z2-9]{8}$/);
  assert.match(b.link_code, /^[A-HJ-NP-Z2-9]{8}$/);
  assert.notEqual(a.link_code, b.link_code);
});

test('under-13 consent comes only from the parent signing the notice, not from link approval', async () => {
  const student = await db.upsertUser('kid1@example.com', 'student');
  await db.updateUserProfile(student.id, { age: 10, country: 'United States' });
  const refreshed = await db.getUser(student.id);
  assert.equal(refreshed.consent_required, true);
  assert.equal(refreshed.consent_granted_at, null);

  const parent = await db.upsertUser('mom1@example.com', 'parent');
  const result = await db.createLinkFromCode(parent.id, student.link_code);
  assert.equal(result.ok, true);
  assert.equal(result.link.status, 'pending');

  // The initiator cannot also approve.
  const selfApprove = await db.approveLink(result.link.id, parent.id);
  assert.equal(selfApprove.ok, false);
  assert.equal(selfApprove.reason, 'cannot-self-approve');

  // The child approving the link is NOT parental consent.
  const approved = await db.approveLink(result.link.id, student.id);
  assert.equal(approved.ok, true);
  assert.equal((await db.getUser(student.id)).consent_granted_at, null, 'a child cannot consent for themselves');

  // A stranger parent with no link cannot sign.
  const stranger = await db.upsertUser('stranger1@example.com', 'parent');
  const bad = await db.recordParentalConsent(stranger.id, student.id, { signerName: 'X', noticeVersion: 'v1' });
  assert.equal(bad.ok, false);

  // The linked parent signs -> consent granted and recorded.
  const signed = await db.recordParentalConsent(parent.id, student.id, { signerName: 'Pat Parent', noticeVersion: '2026-11-25' });
  assert.equal(signed.ok, true);
  assert.ok((await db.getUser(student.id)).consent_granted_at);
  const recs = await db.listParentalConsents(student.id);
  assert.equal(recs.length, 1);
  assert.equal(recs[0].signer_name, 'Pat Parent');

  const linked = await db.listLinkedStudents(parent.id);
  assert.equal(linked.length, 1);
  assert.equal(linked[0].id, student.id);
});

test('a parent who used the child\'s code needs the child to confirm before consent unlocks', async () => {
  const student = await db.upsertUser('kid9@example.com', 'student');
  await db.updateUserProfile(student.id, { age: 9 });
  const parent = await db.upsertUser('dad9@example.com', 'parent');
  const link = await db.createLinkFromCode(parent.id, student.link_code);
  const r = await db.recordParentalConsent(parent.id, student.id, { signerName: 'Dad', noticeVersion: 'v' });
  assert.equal(r.ok, true);
  assert.equal(r.awaitingChild, true, 'a code alone is not enough');
  assert.equal((await db.listLinkedStudents(parent.id))[0].link_status, 'pending');
  assert.ok(!(await db.getUser(student.id)).consent_granted_at, 'still locked');
  const ok = await db.approveLink(link.link.id, student.id);
  assert.equal(ok.consentGranted, true);
  assert.equal((await db.listLinkedStudents(parent.id))[0].link_status, 'active');
  assert.ok((await db.getUser(student.id)).consent_granted_at, 'unlocked once the child confirms');
});

test('a stranger with the code who signs consent never unlocks the child if the child says no', async () => {
  const student = await db.upsertUser('kid9b@example.com', 'student');
  await db.updateUserProfile(student.id, { age: 10 });
  const stranger = await db.upsertUser('stranger9b@example.com', 'parent');
  const link = await db.createLinkFromCode(stranger.id, student.link_code);
  await db.recordParentalConsent(stranger.id, student.id, { signerName: 'X', noticeVersion: 'v' });
  await db.rejectLink(link.link.id, student.id);
  assert.ok(!(await db.getUser(student.id)).consent_granted_at);
  assert.equal((await db.recordParentalConsent(stranger.id, student.id, { signerName: 'X', noticeVersion: 'v' })).ok, false);
});

test('revoking consent deletes the child account but keeps the consent record', async () => {
  const student = await db.upsertUser('kid10@example.com', 'student');
  await db.updateUserProfile(student.id, { age: 11 });
  const parent = await db.upsertUser('mom10@example.com', 'parent');
  const link = await db.createLinkFromCode(parent.id, student.link_code);
  await db.recordParentalConsent(parent.id, student.id, { signerName: 'Mom', noticeVersion: 'v' });
  await db.approveLink(link.link.id, student.id);
  const other = await db.upsertUser('other10@example.com', 'parent');
  assert.equal((await db.revokeParentalConsent(other.id, student.id)).ok, false, 'only the linked parent can revoke');
  assert.equal((await db.revokeParentalConsent(parent.id, student.id)).ok, true);
  assert.equal(await db.getUser(student.id), null);
  const recs = await db.listParentalConsents(student.id);
  assert.ok(recs[0].revoked_at);
});

test('exportUserData returns the account and its records', async () => {
  const u = await db.upsertUser('export1@example.com', 'student');
  await db.logActivity(u.id, 'signin', {});
  const out = await db.exportUserData(u.id);
  assert.equal(out.account.email, 'export1@example.com');
  assert.ok(out.tables.activity_log.length >= 1);
  assert.equal(await db.exportUserData('00000000-0000-0000-0000-000000000000'), null);
});

test('retention purge removes unconsented under-13 accounts after 14 days and nothing else', async () => {
  const kid = await db.upsertUser('stale-kid@example.com', 'student');
  await db.updateUserProfile(kid.id, { age: 10 });
  const teen = await db.upsertUser('teen-keep@example.com', 'student');
  await db.updateUserProfile(teen.id, { age: 15 });
  // Not yet 14 days old: kept.
  await db.purgeExpiredData(Date.now() + 13 * 86400000);
  assert.ok(await db.getUser(kid.id));
  // 15 days later: the unconsented child goes; the teen stays.
  await db.purgeExpiredData(Date.now() + 15 * 86400000);
  assert.equal(await db.getUser(kid.id), null);
  assert.ok(await db.getUser(teen.id));
});

test('approveLink and rejectLink gate access and reset on retry', async () => {
  const student = await db.upsertUser('kid2@example.com', 'student');
  const parent = await db.upsertUser('mom2@example.com', 'parent');
  const stranger = await db.upsertUser('stranger@example.com', 'parent');

  const r = await db.createLinkFromCode(parent.id, student.link_code);
  assert.equal(r.link.status, 'pending');

  // Stranger cannot approve someone else's invitation.
  const notAllowed = await db.approveLink(r.link.id, stranger.id);
  assert.equal(notAllowed.ok, false);

  // Student rejects.
  const rej = await db.rejectLink(r.link.id, student.id);
  assert.equal(rej.ok, true);
  assert.equal(rej.link.status, 'rejected');

  // Parent re-initiates with the same code -> pending again so the
  // student gets a fresh chance to approve.
  const retry = await db.createLinkFromCode(parent.id, student.link_code);
  assert.equal(retry.link.status, 'pending');

  // Pending list shows the invitation on the student's side.
  const pending = await db.listPendingLinksForUser(student.id);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].initiated_by_email, parent.email);
});

test('createLinkFromCode rejects same-role and self links', async () => {
  const studentA = await db.upsertUser('studentA@example.com', 'student');
  const studentB = await db.upsertUser('studentB@example.com', 'student');
  const same = await db.createLinkFromCode(studentA.id, studentB.link_code);
  assert.equal(same.ok, false);
  assert.equal(same.reason, 'same-role');

  const self = await db.createLinkFromCode(studentA.id, studentA.link_code);
  assert.equal(self.ok, false);
  assert.equal(self.reason, 'self');
});

test('PhotoAtrium: save / list / get / delete round-trip per user', async () => {
  const u = await db.upsertUser('photo-test@example.com', 'student');
  // Empty list to start.
  let list = await db.listPhotoSolves(u.id);
  assert.equal(list.length, 0);
  assert.equal(await db.countPhotoSolves(u.id), 0);

  // Save one solve.
  const saved = await db.savePhotoSolve(u.id, {
    thumbnailData: 'data:image/jpeg;base64,iVBOR',
    detectedProblem: '2x + 4 = 10',
    solutionContent: '<problem>2x + 4 = 10</problem><answer>x = 3</answer>',
    subject: 'algebra',
    model: 'claude-test',
  });
  assert.ok(saved.id, 'save should return an id');

  // List shows it.
  list = await db.listPhotoSolves(u.id);
  assert.equal(list.length, 1);
  assert.equal(list[0].detected_problem, '2x + 4 = 10');
  assert.equal(list[0].subject, 'algebra');
  assert.ok((list[0].preview || '').length > 0, 'list rows include a solution preview');
  assert.equal(await db.countPhotoSolves(u.id), 1);

  // Get the full row.
  const full = await db.getPhotoSolve(u.id, saved.id);
  assert.ok(full);
  assert.ok(full.solution_content.includes('<answer>x = 3</answer>'));

  // Another user cannot read or delete this user's row.
  const stranger = await db.upsertUser('photo-stranger@example.com', 'student');
  assert.equal(await db.getPhotoSolve(stranger.id, saved.id), null);
  assert.equal(await db.deletePhotoSolve(stranger.id, saved.id), false);

  // Owner deletes successfully.
  assert.equal(await db.deletePhotoSolve(u.id, saved.id), true);
  assert.equal(await db.countPhotoSolves(u.id), 0);
});

test('deleteUserAccount removes the user and cascades cleanly', async () => {
  const me = await db.upsertUser('del-me@example.com', 'student');
  await db.updateUserProfile(me.id, { age: 14, country: 'United States' });
  await db.upsertStudentProfile(me.id, { displayName: 'Del Me', timezone: 'UTC' });
  await db.logQuizAttempt(me.id, { courseId: 'c', bookId: 'b', sectionIdx: 0, score: 8, total: 10, passed: true });
  await db.logActivity(me.id, 'signin', {});

  // Confirm the data is there before delete.
  assert.ok(await db.getUser(me.id));
  assert.ok(await db.getStudentProfile(me.id));

  const removed = await db.deleteUserAccount(me.id);
  assert.equal(removed, true);
  assert.equal(await db.getUser(me.id), null);
  assert.equal(await db.getStudentProfile(me.id), null);

  // Deleting an already-gone user should not throw and should return false.
  const second = await db.deleteUserAccount(me.id);
  assert.equal(second, false);
});

test('isParentOfStudent enforces authorisation correctly', async () => {
  const student = await db.upsertUser('iso-student@example.com', 'student');
  const parent = await db.upsertUser('iso-parent@example.com', 'parent');
  const stranger = await db.upsertUser('iso-stranger@example.com', 'parent');
  const inv = await db.createLinkFromCode(parent.id, student.link_code);
  // After two-sided approval was introduced, the link sits in 'pending'
  // until both sides agree. isParentOfStudent only authorises 'active'
  // links, so the student must approve before the parent gets access.
  assert.equal(await db.isParentOfStudent(parent.id, student.id), false);
  await db.approveLink(inv.link.id, student.id);
  assert.equal(await db.isParentOfStudent(parent.id, student.id), true);
  assert.equal(await db.isParentOfStudent(stranger.id, student.id), false);
});

// ---------- Activity log + quiz attempts ----------

test('logQuizAttempt records the attempt and an activity entry', async () => {
  const u = await db.upsertUser('quizzer1@example.com', 'student');
  await db.logQuizAttempt(u.id, {
    courseId: 'algebra', bookId: 'b1', sectionIdx: 0,
    score: 8, total: 10, passed: true,
  });
  const attempts = await db.listQuizAttempts(u.id);
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].score, 8);
  assert.equal(attempts[0].passed, true);

  const activity = await db.listActivity(u.id);
  assert.ok(activity.some(a => a.kind === 'quiz_pass'));
});

test('listWeakSections surfaces sections failed >= the threshold', async () => {
  const u = await db.upsertUser('weakstudent@example.com', 'student');
  // Two failures on the same section; one on another.
  for (let i = 0; i < 2; i++) {
    await db.logQuizAttempt(u.id, { courseId: 'algebra', bookId: 'b1', sectionIdx: 0, score: 4, total: 10, passed: false });
  }
  await db.logQuizAttempt(u.id, { courseId: 'algebra', bookId: 'b2', sectionIdx: 1, score: 5, total: 10, passed: false });

  const weak = await db.listWeakSections(u.id, 2);
  assert.equal(weak.length, 1);
  assert.equal(weak[0].book_id, 'b1');
  assert.equal(Number(weak[0].failures), 2);
});

// ---------- Profile / consent helper ----------

test('consent helper returns true for ages under 13 and false otherwise', () => {
  const fn = require('../db-jsonfile')._consentRequiredForAge;
  assert.equal(fn(8), true);
  assert.equal(fn(12), true);
  assert.equal(fn(13), false);
  assert.equal(fn(45), false);
  assert.equal(fn(null), false);
});

// ---------- Profiles ----------

test('upsertStudentProfile defaults sensibly and saves partial updates', async () => {
  const u = await db.upsertUser('profile1@example.com', 'student');
  const p1 = await db.upsertStudentProfile(u.id, {
    displayName: 'Test Student', schoolName: 'Atrium HS', gradeLevel: '9th',
    subjects: ['math'], studyPlanCourses: ['algebra', 'geometry'],
    studyGoal: 'Ace Algebra 1', timezone: 'America/Los_Angeles',
    reminderEnabled: true, reminderFrequency: 'mwf', reminderTimeLocal: '17:30',
    reminderContent: 'continuation',
  });
  assert.equal(p1.display_name, 'Test Student');
  assert.equal(p1.timezone, 'America/Los_Angeles');
  assert.deepEqual(p1.subjects, ['math']);
  assert.equal(p1.reminder_frequency, 'mwf');

  // Partial update preserves untouched fields.
  const p2 = await db.upsertStudentProfile(u.id, { reminderEnabled: false });
  assert.equal(p2.reminder_enabled, false);
  assert.equal(p2.display_name, 'Test Student');
  assert.equal(p2.school_name, 'Atrium HS');
});

test('upsertParentProfile saves preferences', async () => {
  const u = await db.upsertUser('profile-parent@example.com', 'parent');
  const p = await db.upsertParentProfile(u.id, {
    displayName: 'Test Parent', relationship: 'guardian',
    timezone: 'America/New_York',
    weeklyDigestEnabled: true, weeklyDigestDay: 1, weeklyDigestTimeLocal: '08:30',
  });
  assert.equal(p.relationship, 'guardian');
  assert.equal(p.weekly_digest_day, 1);
});

test('setParentAuthorisedReminders toggles the student-side flag', async () => {
  const u = await db.upsertUser('auth-target@example.com', 'student');
  let p = await db.setParentAuthorisedReminders(u.id, true);
  assert.equal(p.parent_authorised_reminders, true);
  p = await db.setParentAuthorisedReminders(u.id, false);
  assert.equal(p.parent_authorised_reminders, false);
});
