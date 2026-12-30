function normalizeToken(token) {
  return String(token).trim();
}

function privatePad(token) {
  return normalizeToken(token);
}

exports.normalizeToken = normalizeToken;
module.exports.formatBanner = function formatBanner(token) {
  return privatePad(token);
};
