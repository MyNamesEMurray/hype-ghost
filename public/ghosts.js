// The cast as characters: one sheet-ghost drawing, a face per archetype.
// Shared by the deck's séance row, the setup wizard and the Settings cast
// editor, so a ghost looks like the same someone everywhere. The body takes
// its hue from the --gc custom property on any ancestor (DESIGN.md: ghost
// colors are never hardcoded), and a `.talking` ancestor swaps the resting
// mouth for an open, moving one (styles in theme.css → .ghost-char).
(function () {
  const BODY = 'M32 3C16 3 7 16 7 33v38l8.3-6 8.3 6 8.4-6 8.4 6 8.3-6 8.3 6V33C57 16 48 3 32 3z';
  const INK = 'var(--ink)';
  const s = (d, w = 3.2) => `<path d="${d}" fill="none" stroke="${INK}" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round"/>`;
  const dot = (cx, cy, r) => `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${INK}"/>`;

  // eyes + resting mouth per archetype; every face shares the talking mouth
  const FACES = {
    curious: dot(23, 31, 4.2) + dot(41, 31, 4.2) + `<circle class="mouth-idle" cx="32" cy="45" r="3" fill="none" stroke="${INK}" stroke-width="2.8"/>`,
    hype: s('M18 33q5-6 10 0') + s('M36 33q5-6 10 0') + `<path class="mouth-idle" d="M23 41q9 11 18 0z" fill="${INK}"/>`,
    lurker: `<path d="M18 30a5 5 0 0 0 10 0z" fill="${INK}"/><path d="M36 30a5 5 0 0 0 10 0z" fill="${INK}"/>` + s('M17 29h12M35 29h12', 2.6) + `<g class="mouth-idle">${s('M28 46q5 2 9-2', 2.8)}</g>`,
    deadpan: s('M18 32h10M36 32h10', 3.6) + `<g class="mouth-idle">${s('M27 45h10', 3)}</g>`,
    nerd: `<circle cx="23" cy="31" r="6.5" fill="none" stroke="${INK}" stroke-width="2.4"/><circle cx="41" cy="31" r="6.5" fill="none" stroke="${INK}" stroke-width="2.4"/>` + s('M29.5 31h5', 2.4) + dot(23, 31, 2.6) + dot(41, 31, 2.6) + `<g class="mouth-idle">${s('M27 45q5 4 10 0', 2.8)}</g>`,
    goblin: dot(22, 31, 4.8) + dot(42, 32, 3) + `<g class="mouth-idle">${s('M20 41q12 10 24 0', 3)}<rect x="27" y="43.5" width="4" height="4" rx="1" fill="#fff"/></g>`,
  };
  const TALK = `<ellipse class="mouth-talk" cx="32" cy="45" rx="5" ry="5.5" fill="${INK}"/>`;

  /**
   * Markup for one ghost character. Wrap it in an element carrying --gc.
   * @param {string} [archetype]  curious | hype | lurker | deadpan | nerd | goblin
   * @param {string} [label]      accessible name (decorative when omitted)
   */
  function ghostSvg(archetype, label) {
    const face = FACES[archetype] || FACES.curious;
    const a11y = label ? `role="img" aria-label="${String(label).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`)}"` : 'aria-hidden="true"';
    return `<svg class="ghost-svg" viewBox="0 0 64 76" ${a11y}>`
      + `<path d="${BODY}" fill="var(--gc, var(--ghost))"/>`
      + `<ellipse cx="22" cy="16" rx="7" ry="4.5" fill="#fff" opacity=".22" transform="rotate(-24 22 16)"/>`
      + face + TALK + `</svg>`;
  }

  window.HG = Object.assign(window.HG || {}, { ghostSvg, FACE_IDS: Object.keys(FACES) });
})();
