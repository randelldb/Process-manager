import { javascript } from '@codemirror/lang-javascript';
import { markdown } from '@codemirror/lang-markdown';
import { python } from '@codemirror/lang-python';
import { StreamLanguage } from '@codemirror/language';
import { shell } from '@codemirror/legacy-modes/mode/shell';
import { oneDark } from '@codemirror/theme-one-dark';
import CodeMirror, { EditorView } from '@uiw/react-codemirror';
import { useEffect, useMemo, useState } from 'react';

export type EditorLanguage = 'markdown' | 'python' | 'javascript' | 'typescript' | 'shell' | 'text';

export function languageForFile(name: string): EditorLanguage {
  const ext = name.split('.').pop()?.toLowerCase();
  if (ext === 'py') return 'python';
  if (ext === 'js' || ext === 'mjs' || ext === 'cjs' || ext === 'json') return 'javascript';
  if (ext === 'ts' || ext === 'mts') return 'typescript';
  if (ext === 'sh' || ext === 'bash') return 'shell';
  if (ext === 'md') return 'markdown';
  return 'text';
}

function usePrefersDark() {
  const [dark, setDark] = useState(() => window.matchMedia('(prefers-color-scheme: dark)').matches);
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => setDark(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  return dark;
}

export function CodeEditor({
  value,
  onChange,
  language,
  minHeight = '320px',
}: {
  value: string;
  onChange: (value: string) => void;
  language: EditorLanguage;
  minHeight?: string;
}) {
  const dark = usePrefersDark();
  const extensions = useMemo(() => {
    const lang =
      language === 'markdown'
        ? [markdown()]
        : language === 'python'
          ? [python()]
          : language === 'javascript'
            ? [javascript()]
            : language === 'typescript'
              ? [javascript({ typescript: true })]
              : language === 'shell'
                ? [StreamLanguage.define(shell)]
                : [];
    return [...lang, EditorView.lineWrapping];
  }, [language]);

  return (
    <div className="overflow-hidden rounded-md border text-sm">
      <CodeMirror
        value={value}
        onChange={onChange}
        extensions={extensions}
        theme={dark ? oneDark : 'light'}
        minHeight={minHeight}
        basicSetup={{ foldGutter: false }}
      />
    </div>
  );
}
