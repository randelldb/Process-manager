import { Fragment, type ReactNode } from 'react';

/** Small, safe markdown renderer: headings, lists, code, bold, italic, inline code, links. */
export function Markdown({ text }: { text: string }) {
  const blocks: ReactNode[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.startsWith('```')) {
      const code: string[] = [];
      for (i++; i < lines.length && !lines[i]!.startsWith('```'); i++) code.push(lines[i]!);
      blocks.push(
        <pre key={i} className="my-2 overflow-x-auto rounded-md bg-muted p-3 font-mono text-xs">
          {code.join('\n')}
        </pre>,
      );
    } else if (/^\s*[-*] /.test(line)) {
      const items: string[] = [];
      for (; i < lines.length && /^\s*[-*] /.test(lines[i]!); i++)
        items.push(lines[i]!.replace(/^\s*[-*] /, ''));
      i--;
      blocks.push(
        <ul key={i} className="my-1 list-disc pl-5">
          {items.map((t, j) => (
            <li key={j}>{inline(t)}</li>
          ))}
        </ul>,
      );
    } else if (/^\s*\d+\. /.test(line)) {
      const items: string[] = [];
      for (; i < lines.length && /^\s*\d+\. /.test(lines[i]!); i++)
        items.push(lines[i]!.replace(/^\s*\d+\. /, ''));
      i--;
      blocks.push(
        <ol key={i} className="my-1 list-decimal pl-5">
          {items.map((t, j) => (
            <li key={j}>{inline(t)}</li>
          ))}
        </ol>,
      );
    } else if (/^#{1,4} /.test(line)) {
      blocks.push(
        <p key={i} className="mt-2 font-semibold">
          {inline(line.replace(/^#+ /, ''))}
        </p>,
      );
    } else if (line.trim() === '') {
      blocks.push(<div key={i} className="h-2" />);
    } else {
      blocks.push(<p key={i}>{inline(line)}</p>);
    }
  }
  return <div className="text-sm leading-relaxed wrap-anywhere">{blocks}</div>;
}

function inline(text: string): ReactNode {
  const parts = text.split(/(`[^`]+`|\*\*[^*]+\*\*|\*[^*\s][^*]*\*|\[[^\]]+\]\([^)]+\))/g);
  return parts.map((p, i) => {
    if (p.startsWith('`') && p.endsWith('`'))
      return (
        <code key={i} className="rounded bg-muted px-1 font-mono text-xs">
          {p.slice(1, -1)}
        </code>
      );
    if (p.startsWith('**') && p.endsWith('**')) return <strong key={i}>{p.slice(2, -2)}</strong>;
    if (p.length > 2 && p.startsWith('*') && p.endsWith('*'))
      return <em key={i}>{p.slice(1, -1)}</em>;
    const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(p);
    if (link && /^(https?:\/\/|\/)/.test(link[2]!))
      return (
        <a
          key={i}
          className="underline"
          href={link[2]}
          target={link[2]!.startsWith('/') ? undefined : '_blank'}
          rel="noreferrer"
        >
          {link[1]}
        </a>
      );
    return <Fragment key={i}>{p}</Fragment>;
  });
}
