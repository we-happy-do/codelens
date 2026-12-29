import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "CodeLens · 受控检索与问题定位平台",
  description: "面向受控目录与隔离推理后端的零源码泄露中文问题定位工作台",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="zh-CN">
      <body className="min-h-screen bg-[var(--cl-bg)] text-[var(--cl-ink)] antialiased">
        {children}
      </body>
    </html>
  );
}
