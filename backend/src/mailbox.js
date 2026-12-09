const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const localPart = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/i;

function isHostname(value) {
  return typeof value === 'string' && value.length <= 253 && value.split('.').every(label => dnsLabel.test(label));
}

function isMailbox(value) {
  if (typeof value !== 'string' || value.length > 254) return false;
  const [local, domain, extra] = value.split('@');
  return extra === undefined && local.length <= 64 && localPart.test(local) &&
    isHostname(domain) && domain.includes('.');
}

function normalizeMailbox(value) {
  if (typeof value !== 'string' || /[\r\n]/.test(value)) return null;
  const address = value.trim();
  return isMailbox(address) ? address.toLowerCase() : null;
}

module.exports = { isHostname, isMailbox, normalizeMailbox };
