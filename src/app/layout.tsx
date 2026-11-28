import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'Outlier Agent — American Hairline Discovery & Breakdown Desk',
  description: 'Viral outlier video radar, script reverse-engineering & production pipeline for American Hairline',
  applicationName: 'Outlier Agent',
  manifest: '/manifest.webmanifest',
  appleWebApp: { capable: true, title: 'Outlier Agent', statusBarStyle: 'black-translucent' },
  icons: { icon: [{ url: '/icon.svg', type: 'image/svg+xml' }, { url: '/icons/icon-192.png', sizes: '192x192' }], apple: '/icons/icon-192.png' },
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body>{children}<script dangerouslySetInnerHTML={{ __html: "if ('serviceWorker' in navigator) window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));" }} /></body>
    </html>
  );
}
