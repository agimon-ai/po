const SEMANTIC_TAGS = new Set([
  'html',
  'body',
  'main',
  'article',
  'section',
  'header',
  'footer',
  'nav',
  'aside',
  'div',
  'span',
  'p',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'br',
  'hr',
  'strong',
  'b',
  'em',
  'i',
  'u',
  's',
  'del',
  'small',
  'sub',
  'sup',
  'mark',
  'blockquote',
  'pre',
  'code',
  'ul',
  'ol',
  'li',
  'dl',
  'dt',
  'dd',
  'a',
]);
interface HtmlNode {
  type: string;
  name?: string;
  parent?: HtmlNode | null;
}
/** No resource-capable elements, CSS, attributes, or automatic navigation survive this policy. */
export function authorHtmlPolicy(html: string) {
  if (typeof html !== 'string' || html.length > 128 * 1024 || (html.match(/</g)?.length ?? 0) > 10000)
    throw new Error('The HTML preview is too large.');
  return {
    ignoreDomNode(node: HtmlNode, parent: HtmlNode | undefined) {
      if (node.type !== 'text' && (!node.name || !SEMANTIC_TAGS.has(node.name))) return true;
      let depth = 0;
      let ancestor: HtmlNode | null | undefined = parent;
      while (ancestor) {
        if (++depth > 64) return true;
        ancestor = ancestor.parent;
      }
      return false;
    },
    domVisitors: {
      onElement(element: { attribs: Record<string, string> }) {
        element.attribs = {};
      },
    },
  };
}
