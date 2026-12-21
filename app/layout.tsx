import { connection } from "next/server";
import type { Metadata, Viewport } from "next";
import "./globals.css";
import "./depth.css";
export const viewport: Viewport = { themeColor: "#151927" };
export const metadata: Metadata = {
  title: "Aether",
  icons: { apple: "/aether-192.png" },
  description: "Личные диалоги и общий чат Aether",
};
export default async function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  await connection();
  return (
    <html lang="ru">
      <body>{children}</body>
    </html>
  );
}
