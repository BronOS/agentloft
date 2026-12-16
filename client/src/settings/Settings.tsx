export function Settings({ section }: { section: string | undefined }) {
  return <main className="al-page">Settings: {section ?? 'appearance'}</main>
}
