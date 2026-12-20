type Props = {
  text: string;
  onChange: (value: string) => void;
};

export function NotesPanel({ text, onChange }: Props) {
  return (
    <div className="notes-panel">
      <textarea
        className="notes-panel__input"
        value={text}
        onChange={(event) => onChange(event.target.value)}
        spellCheck={false}
      />
    </div>
  );
}
