// Renders Genie's markdown answers. Raw HTML in the text is shown as text (never rendered), and only http(s) and
// mailto links become links (opened in a new tab).
import { useMemo } from 'react';
import { Marked, type Tokens } from 'marked';

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const md = new Marked({
  gfm: true,
  breaks: true,
  renderer: {
    html({ text }: Tokens.HTML | Tokens.Tag) {
      return escapeHtml(text);
    },
    link({ href, title, tokens }: Tokens.Link) {
      const text = this.parser.parseInline(tokens);
      if (!/^(https?:|mailto:)/i.test(href)) return text;
      const t = title ? ` title="${escapeHtml(title)}"` : '';
      return `<a href="${escapeHtml(href)}"${t} target="_blank" rel="noreferrer noopener">${text}</a>`;
    },
    image({ text }: Tokens.Image) {
      return escapeHtml(text); // no remote images in answers
    },
  },
});

export function Markdown({ text }: { text: string }) {
  const html = useMemo(() => md.parse(text, { async: false }), [text]);
  return (
    <div
      className="text-sm leading-relaxed space-y-2 break-words
        [&_strong]:font-semibold [&_a]:text-link [&_a]:underline-offset-2 hover:[&_a]:underline [&_a]:break-all
        [&_ul]:list-disc [&_ul]:pl-5 [&_ul]:space-y-1 [&_ol]:list-decimal [&_ol]:pl-5 [&_ol]:space-y-1
        [&_h1]:text-base [&_h1]:font-semibold [&_h2]:text-base [&_h2]:font-semibold [&_h3]:font-semibold
        [&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:font-mono [&_code]:text-[12px]
        [&_pre]:overflow-auto [&_pre]:rounded-lg [&_pre]:bg-muted [&_pre]:p-2
        [&_table]:w-full [&_table]:text-xs [&_th]:border-b [&_th]:text-left [&_th]:p-1 [&_td]:border-b [&_td]:p-1
        [&_blockquote]:border-l-2 [&_blockquote]:pl-3 [&_blockquote]:text-muted-foreground"
      // Safe: raw HTML is escaped by the renderer above and links are restricted to http(s)/mailto.
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}
