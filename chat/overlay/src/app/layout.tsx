import type { Metadata, Viewport } from 'next';
import Script from 'next/script';
import './globals.css';
import './webgfa-chat.css';

export const metadata: Metadata = {
  title: 'Messages | WеbGFА',
  icons: { icon: '/favicon.ico' },
  robots: { index: false, follow: false },
};

export const viewport: Viewport = {
  viewportFit: 'cover',
  interactiveWidget: 'resizes-content',
  themeColor: '#0b0d12',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return <html lang="en" data-appearance="dark"><head><link rel="stylesheet" href="/assets/css/messages.css" /></head><body><Script src="/assets/js/site.js" strategy="afterInteractive" />{children}</body></html>;
}


