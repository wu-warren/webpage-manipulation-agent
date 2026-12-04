import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Webpage Manipulation Agent",
  description: "Change any webpage with plain-English instructions.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
