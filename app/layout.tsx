import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Webpage Manipulation Agent",
  description: "Reshape any approved public webpage with plain-English instructions — verified, reversible, private to you.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
