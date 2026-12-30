"use strict";

// Only use this predicate in the pristine prefix of a portable batch. A
// previous definition could change even a built-in like \gamma. The first
// unrecognized expression and its successors need the ordered TeX document.
//
// These base and AMS commands produce symbols or format their arguments
// locally. Match whole control words (TeX's GetCS), including those inside
// arguments. Never assume an unknown extension or a raw character expander
// is inert: \U{5C}def can introduce a definition without a literal \def.
const localCommands = new Set(
  `
  alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi
  omicron pi rho sigma tau upsilon phi chi psi omega
  varepsilon vartheta varpi varrho varsigma varphi
  Gamma Delta Theta Lambda Xi Pi Sigma Upsilon Phi Psi Omega
  ge geq le leq ne neq approx cong equiv infty partial nabla in notin
  sum prod int lim sin cos tan exp ln log min max cdot times div pm mp ast
  to rightarrow leftarrow ldots cdots dots quad qquad
  frac dfrac tfrac binom sqrt left right lvert rvert vert Vert lVert rVert
  langle rangle underline overline bar vec hat dot ddot operatorname text
  mathbin mathrm mathbf mathit mathbb mathcal mathfrak mathscr mathsf mathtt
  `
    .trim()
    .split(/\s+/),
);

function isIndependent(tex) {
  // Avoid comments, argument substitutions, nested math and alternate
  // character spellings. A miss just takes the ordinary conversion path.
  if (/[#%$&]|\^\^/.test(tex)) return false;
  let tagged = false;
  for (const match of tex.matchAll(/\\([a-zA-Z]+|[\s\S]?)/g)) {
    const name = match[1];
    if (localCommands.has(name) || (name.length === 1 && " ,:;!{}|".includes(name))) continue;
    // The default NoTags formatter resets currentTag on each equation and
    // has no automatic counter. It reparses the argument, so accept only
    // literal labels. \label, references and custom tag forms stay ordered.
    if (name !== "tag" || tagged) return false;
    const tail = tex.slice(match.index + match[0].length);
    if (!/^\s*(?:\*\s*)?\{[A-Za-z0-9 .:()-]{1,128}\}/.test(tail)) return false;
    tagged = true;
  }
  return true;
}

module.exports = { isIndependent };
