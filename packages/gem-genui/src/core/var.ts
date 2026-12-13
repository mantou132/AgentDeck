import { adoptedStyle, attribute, css, customElement, GemElement } from '@mantou/gem';

const style = css`
  :scope {
    display: none;
  }
`;

/**
 * Hidden reactive variable declaration.
 * Use `value="..."` for non-control state (e.g. `<gen-var name="step" value="1"></gen-var>`)
 * or `expr="..."` for derived values (e.g. `<gen-var name="total" expr="seats * 12"></gen-var>`).
 */
@customElement('gen-var')
@adoptedStyle(style)
export class GenVarElement extends GemElement {
  @attribute name: string;
  @attribute value: string;
  @attribute expr: string;
}
