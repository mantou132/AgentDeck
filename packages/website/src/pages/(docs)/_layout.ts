const style = css`
  :scope {
    display: flex;
    flex-direction: column;
    min-height: 100vh;
  }
  main {
    flex: 1;
    padding: 48px 0 80px;
  }
  .prose {
    width: min(820px, 100% - 40px);
    margin-inline: auto;
    color: var(--text);
    line-height: 1.75;
    word-wrap: break-word;
  }
  @media (max-width: 720px) {
    main {
      padding: 32px 0 56px;
    }
  }
`;

@layout()
@adoptedStyle(style)
export default class DocsLayout extends GemElement {
  @template()
  #render = () => html`
    <app-site-nav></app-site-nav>
    <main>
      <article class="prose">
        <gemkit-outlet></gemkit-outlet>
      </article>
    </main>
    <app-site-footer></app-site-footer>
  `;
}
