// Rewrites CSS that Chromium 69 (the 2020 Samsung TV web engine, see ../tizen) can't parse
// into equivalents it can. The output behaves the same in modern browsers.
//
//  - `inset: X` (Chromium 87+) -> top/right/bottom/left longhands.
//  - A selector list containing `:where()` (Chromium 88+) is split into one rule per
//    selector. Old engines drop a whole rule when any selector in its list is invalid,
//    which takes out e.g. Tailwind's `button, input:where([type=button]) { ... }` reset.
//    Splitting keeps every selector's specificity unchanged.

// Split a value on top-level whitespace, keeping `calc(1px + 2px)` etc. together.
function splitTopLevel(value) {
  const parts = [];
  let depth = 0, cur = '';
  for (const ch of value.trim()) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (/\s/.test(ch) && depth === 0) {
      if (cur) parts.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur) parts.push(cur);
  return parts;
}

module.exports = () => ({
  postcssPlugin: 'postcss-chrome69',
  Declaration: {
    inset(decl) {
      const [top, right = top, bottom = top, left = right] = splitTopLevel(decl.value);
      const sides = { top, right, bottom, left };
      for (const prop of ['top', 'right', 'bottom', 'left']) {
        decl.cloneBefore({ prop, value: sides[prop] });
      }
      decl.remove();
    },
  },
  Rule(rule) {
    if (!rule.selector.includes(':where(') || rule.selectors.length < 2) return;
    for (const selector of rule.selectors) rule.cloneBefore({ selector });
    rule.remove();
  },
});
module.exports.postcss = true;
