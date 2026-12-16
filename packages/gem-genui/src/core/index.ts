import './var.js';
import './surface.js';

export { evaluateExpr, evaluateSingleMustache, hasInterpolation, interpolate, type Scope } from './expr.js';
export {
  hasUnsafeStyleUrl,
  isUnsafeSrcset,
  isUnsafeUrl,
  patchChildren,
  sanitizeFragment,
  stripIncompleteTail,
} from './patch.js';
export { type GenActionDetail, type GenChangeDetail, GenRuntime, parseLiteralValue } from './runtime.js';
export { GenSurfaceElement } from './surface.js';
export { GenVarElement } from './var.js';
