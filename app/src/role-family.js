// ROLE FAMILY: is this posting a developer role, an IT role, or a mix of both?
//
// Pierre asked on 2 Dec 2026 to apply for IT work too (support, sysadmin, M365/Azure admin,
// network/systems), "or a mixture of both", but only when it reaches his money target of 80K.
// Developer roles keep the old rule (unknown pay passes). IT roles are different: plenty of them
// pay 50-65K and say nothing about it, so an IT posting with no pay gets an estimate instead
// of a free pass (pay-estimate.js). That needs a cheap, deterministic way to tell the families apart.
//
// TITLE ONLY, like jobFit's keyword gates. A description mentions "Azure" or "support" in almost
// every developer posting, so reading it would turn half the dev queue into "hybrid".
//
// 'IT' as a word is matched CASE-SENSITIVELY: titles write "IT Support Analyst", and a lowercase
// "it" is an ordinary English word that would otherwise make "Make it happen Developer" an IT role.

const DEV_RE = /\b(developer|programmer|software\s+(engineer|development)|full[\s-]?stack|front[\s-]?end|back[\s-]?end|web\s+engineer|sde|application\s+engineer|product\s+engineer|platform\s+engineer|forward\s+deployed)\b/i;

const IT_WORD_RE = /\bIT\b/;   // case-sensitive on purpose (see above)
const IT_RE = new RegExp([
  'help\\s?desk', 'service\\s+desk', 'desktop\\s+support', 'technical\\s+support', 'tech\\s+support',
  'it\\s+support', 'end[\\s-]?user\\s+support', 'deskside',
  'system\\s+administrator', 'systems\\s+administrator', 'sys\\s?admin', 'system\\s+admin\\b', 'systems\\s+admin\\b',
  'network\\s+(administrator|admin|engineer|analyst|specialist|technician)',
  // NOT a bare "systems engineer": in his store that title is mostly electrical, satellite,
  // mechanical or embedded engineering ("Junior Mechanical Systems Engineer"), not IT.
  '(windows|microsoft|linux|it)\\s+systems\\s+engineer', 'infrastructure\\s+(analyst|specialist|administrator|engineer|technician)',
  '(m365|microsoft\\s+365|office\\s+365|o365|intune|azure|entra|active\\s+directory|endpoint|exchange|sccm|mecm|vmware|windows)\\s+'
    + '(admin|administrator|engineer|specialist|analyst|technician)',
  'cloud\\s+(administrator|admin)', 'workplace\\s+technology', 'end\\s+user\\s+computing',
].map((s) => `\\b${s}`).join('|'), 'i');
const IT_TITLE_RE = /\bIT\s+(analyst|specialist|technician|administrator|admin|coordinator|generalist|operations|support|engineer|consultant|associate|officer)\b/;

// Titles that are a mix by name, even when only one side's word appears.
const HYBRID_RE = /\b(power\s+platform|sharepoint\s+developer|m365\s+developer|microsoft\s+365\s+developer|application\s+support\s+(analyst|specialist|engineer|developer)|systems\s+analyst|integration\s+(analyst|specialist)|it\s+developer|it\s+programmer)\b/i;

// 'dev' | 'it' | 'hybrid' | 'other'
function roleFamily(title) {
  const t = String(title || '').trim();
  if (!t) return 'other';
  if (HYBRID_RE.test(t)) return 'hybrid';
  const dev = DEV_RE.test(t);
  const it = IT_RE.test(t) || IT_TITLE_RE.test(t) || IT_WORD_RE.test(t);
  if (dev && it) return 'hybrid';
  if (it) return 'it';
  if (dev) return 'dev';
  return 'other';
}

module.exports = { roleFamily };
