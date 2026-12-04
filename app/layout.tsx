import type { Metadata } from "next";
import { Work_Sans } from "next/font/google";
import "./globals.css";

// Self-hosted at build time by next/font, so the strict CSP (default-src 'self') still holds.
const workSans = Work_Sans({ subsets: ["latin"], weight: ["300", "400", "500", "600", "700"], variable: "--font-work", display: "swap" });

export const metadata: Metadata = {
  title: "Remix — reshape any webpage",
  description: "Reshape any approved public webpage with plain-English instructions — verified, reversible, private to you.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={workSans.variable}>
      <body>{children}</body>
    </html>
  );
}
