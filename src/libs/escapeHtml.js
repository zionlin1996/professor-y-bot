/**
 * Escape text for safe interpolation into HTML — both Telegram `parse_mode: 'HTML'`
 * messages and the archive page. Use on any user- or LLM-supplied string.
 */
function escapeHtml (str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

module.exports = escapeHtml
