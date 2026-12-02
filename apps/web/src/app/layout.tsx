import type { Metadata } from 'next';
import { Be_Vietnam_Pro } from 'next/font/google';
import './styles.css';
import './qr-order.css';

const beVietnamPro = Be_Vietnam_Pro({
  subsets: ['vietnamese', 'latin'],
  weight: ['400', '500', '600', '700', '800'],
  display: 'swap',
  variable: '--font-be-vietnam-pro',
  fallback: ['system-ui', '-apple-system', 'BlinkMacSystemFont', 'Segoe UI', 'sans-serif'],
});

export const metadata: Metadata = { title: 'OMNIHUB · Restaurant Operations', description: 'POS, kitchen and ingredient operations', manifest: '/manifest.webmanifest', appleWebApp: { capable: true, title: 'OMNIHUB KDS', statusBarStyle: 'default' } };
export default function Layout({ children }: { children: React.ReactNode }) { return <html lang="vi" className={beVietnamPro.variable}><body>{children}</body></html>; }
