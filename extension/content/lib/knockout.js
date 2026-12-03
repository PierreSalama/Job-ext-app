// KNOCKOUT-NO SKIP (Pierre, 2 Dec 2026: "Skip poor matches").
//
// A posting can ask a REQUIRED question about a core requirement ("Have you led an SAP S/4HANA
// implementation?", "Do you hold a P.Eng?") that the candidate honestly answers No. Submitting
// that application spends the platform's daily apply budget on a near-certain rejection. When the
// owner turns this on (autoApply.skipOnKnockoutNo), the executor checks each page before it
// advances and skips the job instead, with the question as the reason.
//
// Deliberately narrow:
//   - only a REQUIRED control counts (an optional "No" is just information);
//   - only a radio or select whose CHOSEN option reads as a plain No;
//   - only a question shaped like a requirement (have / hold / experience / certified / licence /
//     degree ...), and never one where No is the GOOD answer (sponsorship, criminal record,
//     relatives, previous employment, consent, restrictions, self-identification ...).

const NO_RX = /^\s*(no|non|false|none|none of the above|0)\s*[.!]?\s*$/i;

const REQUIREMENT_RX = new RegExp([
  String.raw`\b(do|does) you (currently )?(have|hold|possess)\b`,
  String.raw`\bhave you (ever |previously |personally |directly |independently )?(led|managed|worked (with|on|in)|delivered|used|held|completed|owned|run|built|implemented|helped|supported|designed|coordinated|supervised|overseen|handled)\b`,
  String.raw`\bare you (a |an )?(certified|licensed|registered|proficient|fluent|experienced|familiar|qualified|trained|skilled)\b`,
  String.raw`\b(years?|yrs)\b[^?]{0,60}\bexperience\b`,
  String.raw`\bexperience (with|in|managing|working|using|leading|delivering|running|navigating|preparing)\b`,
  String.raw`\b(must have|minimum of|at least)\b`,
  // bare noun-phrase radios: "Ping Identity implementations *", "Data centre construction experience.*"
  String.raw`\b(experience|implementations?)\s*[.*:]*\s*$`,
  String.raw`^\W*experience\b`,
  String.raw`\bcertif`,
  String.raw`\blicen[cs]e\b`,
  String.raw`\bdesignation\b`,
  String.raw`\bdegree\b`,
  String.raw`\bdiploma\b`,
  String.raw`\bclearance\b`,
  String.raw`\bproficien`,
  String.raw`\bbackground (is )?required\b`,
].join('|'), 'i');

const NOT_REQUIREMENT_RX = new RegExp([
  'sponsor', 'visa', 'immigration', 'work permit', String.raw`authori[sz]`, 'legally', 'eligible to work', 'right to work',
  'criminal', 'convict', String.raw`offen[cs]e`, 'relative', 'related to', String.raw`(?<!multi-)family`, 'referred', 'referral',
  String.raw`(worked|been employed|employed) (for|at|by)\b`, String.raw`previously (worked|employed|applied)`, String.raw`\bapplied\b`,
  String.raw`current(ly)? (employ|work)`, 'non-?compete', 'restrict', 'conflict', 'disab', 'veteran', 'indigenous',
  'gender', 'race', 'ethnic', 'pronoun', 'preferred name', String.raw`accommodat`, 'consent', 'agree', 'acknowledg',
  'background check', String.raw`drug (test|screen)`, String.raw`relocat`, String.raw`commut`, 'travel', 'overtime', String.raw`\bshifts?\b`,
  'weekend', 'night', 'on-?call', String.raw`\bcontract\b`, 'salary', 'compensation', 'notice period', 'start date',
  'age of 18', String.raw`over 18`, String.raw`any questions`, String.raw`anything else`, 'linkedin', 'website', 'portfolio', 'github',
  String.raw`\baccount\b`, String.raw`\bown (a )?(car|vehicle)\b`, 'reliable transportation',
].join('|'), 'i');

export function isRequirementQuestion(question) {
  const q = String(question || '').replace(/\s+/g, ' ').trim();
  if (!q) return false;
  if (NOT_REQUIREMENT_RX.test(q)) return false;
  return REQUIREMENT_RX.test(q);
}

export function isNoAnswer(value) {
  return NO_RX.test(String(value == null ? '' : value));
}

// Pure decision: returns the question when this answered control is a knockout, else null.
export function knockoutVerdict({ question, answer, required }) {
  if (!required) return null;
  if (!isNoAnswer(answer)) return null;
  if (!isRequirementQuestion(question)) return null;
  return String(question).replace(/\s+/g, ' ').trim().slice(0, 200);
}

function optionText(input) {
  try {
    const own = input.closest('label');
    if (own && own.textContent.trim()) return own.textContent.trim();
    if (input.id) {
      const l = input.ownerDocument.querySelector(`label[for="${CSS.escape(input.id)}"]`);
      if (l && l.textContent.trim()) return l.textContent.trim();
    }
    return String(input.getAttribute('aria-label') || input.value || '').trim();
  } catch { return ''; }
}

function looksRequired(el, question, requiredByQuestionTitle) {
  try {
    if (el.required || el.getAttribute('aria-required') === 'true') return true;
    const grp = el.closest('[role="radiogroup"], fieldset, [data-required], [aria-required]');
    if (grp && (grp.getAttribute('aria-required') === 'true' || grp.getAttribute('data-required') === '1'
      || grp.querySelector('[required], [aria-required="true"]'))) return true;
    if (/\*\s*$/.test(String(question || '').trim()) || /\brequired\b/i.test(String(question || ''))) return true;
    if (typeof requiredByQuestionTitle === 'function' && requiredByQuestionTitle(el)) return true;
  } catch {}
  return false;
}

// Scan the CURRENT page for an answered required requirement-question whose answer is No.
// Label helpers are injected (autofill.js owns them) so this module stays DOM-light and testable.
export function findKnockout(root, { radioGroupLabel, selectGroupLabel, requiredByQuestionTitle } = {}) {
  if (!root || !root.querySelectorAll) return null;
  const seen = new Set();
  for (const r of root.querySelectorAll('input[type="radio"]:checked')) {
    const key = r.name || r.id;
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    let q = '';
    try { q = typeof radioGroupLabel === 'function' ? radioGroupLabel(r) : ''; } catch {}
    const hit = knockoutVerdict({ question: q, answer: optionText(r), required: looksRequired(r, q, requiredByQuestionTitle) });
    if (hit) return { question: hit, answer: optionText(r) };
  }
  for (const s of root.querySelectorAll('select')) {
    const opt = s.options && s.selectedIndex >= 0 ? s.options[s.selectedIndex] : null;
    if (!opt || !opt.value) continue;
    let q = '';
    try { q = typeof selectGroupLabel === 'function' ? selectGroupLabel(s) : ''; } catch {}
    const hit = knockoutVerdict({ question: q, answer: opt.textContent || opt.value, required: looksRequired(s, q, requiredByQuestionTitle) });
    if (hit) return { question: hit, answer: (opt.textContent || '').trim() };
  }
  return null;
}
