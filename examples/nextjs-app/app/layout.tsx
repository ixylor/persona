import type { Metadata } from 'next';
import '@ixylor/persona-react/styles.css';
import './style.css';

export const metadata: Metadata = {
  title: 'Ixylor Persona Demo',
  description: 'Fake and real avatar room demo',
};
export default function Layout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
