import './var.js';
import './surface.js';

export { evaluateExpr, evaluateSingleMustache, hasInterpolation, interpolate, type Scope } from './expr.js';
export { isUnsafeUrl, patchChildren, sanitizeFragment, stripIncompleteTail } from './patch.js';
export { type GenActionDetail, GenRuntime, parseLiteralValue } from './runtime.js';
export { GenSurfaceElement } from './surface.js';
export { GenVarElement } from './var.js';
