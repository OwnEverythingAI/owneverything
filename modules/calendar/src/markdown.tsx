import { Fragment, type ReactNode } from "react";
import { marked, type Token, type Tokens } from "marked";

/**
 * Renders event descriptions from Markdown tokens to React elements. Raw HTML
 * is shown as text and only http(s) and mailto links become anchors, so a
 * description can never inject markup or scripts.
 */
export function Markdown({ source }: { source: string }) {
  if (!source.trim()) return null;
  return <div className="calendar-markdown">{blocks(marked.lexer(source))}</div>;
}

const safeHref = (href: string) => /^(https?:|mailto:)/i.test(href);

function inline(tokens: Token[] | undefined): ReactNode {
  return (tokens ?? []).map((token, n) => {
    switch (token.type) {
      case "strong":
        return <strong key={n}>{inline((token as Tokens.Strong).tokens)}</strong>;
      case "em":
        return <em key={n}>{inline((token as Tokens.Em).tokens)}</em>;
      case "del":
        return <del key={n}>{inline((token as Tokens.Del).tokens)}</del>;
      case "codespan":
        return <code key={n}>{(token as Tokens.Codespan).text}</code>;
      case "br":
        return <br key={n} />;
      case "link": {
        const link = token as Tokens.Link;
        return safeHref(link.href) ? (
          <a key={n} className="text-link" href={link.href} target="_blank" rel="noreferrer noopener">
            {inline(link.tokens)}
          </a>
        ) : (
          <Fragment key={n}>{inline(link.tokens)}</Fragment>
        );
      }
      case "text": {
        const text = token as Tokens.Text;
        return text.tokens ? (
          <Fragment key={n}>{inline(text.tokens)}</Fragment>
        ) : (
          <Fragment key={n}>{decode(text.text)}</Fragment>
        );
      }
      case "escape":
        return <Fragment key={n}>{(token as Tokens.Escape).text}</Fragment>;
      default:
        return <Fragment key={n}>{token.raw}</Fragment>;
    }
  });
}

function blocks(tokens: Token[]): ReactNode {
  return tokens.map((token, n) => {
    switch (token.type) {
      case "paragraph":
        return <p key={n}>{inline((token as Tokens.Paragraph).tokens)}</p>;
      case "heading": {
        const heading = token as Tokens.Heading;
        return <h4 key={n}>{inline(heading.tokens)}</h4>;
      }
      case "list": {
        const list = token as Tokens.List;
        const items = list.items.map((item, i) => (
          <li key={i}>{blocks(item.tokens)}</li>
        ));
        return list.ordered ? <ol key={n}>{items}</ol> : <ul key={n}>{items}</ul>;
      }
      case "blockquote":
        return (
          <blockquote key={n}>{blocks((token as Tokens.Blockquote).tokens)}</blockquote>
        );
      case "code":
        return (
          <pre key={n}>
            <code>{(token as Tokens.Code).text}</code>
          </pre>
        );
      case "text": {
        const text = token as Tokens.Text;
        return <Fragment key={n}>{text.tokens ? inline(text.tokens) : text.text}</Fragment>;
      }
      case "space":
      case "hr":
        return null;
      default:
        return <p key={n}>{token.raw}</p>;
    }
  });
}

/** marked escapes `&<>"'` in text tokens; React escapes again, so undo the first pass. */
function decode(text: string) {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");
}
