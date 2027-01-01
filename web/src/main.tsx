// 应用版入口：空间版 main.tsx 的适配——去掉空间 SDK 的 QueryClient 与
// 外壳容器，换成本地 QueryClient；界面组件 App 原样搬运。
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./theme.css";

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
});

const rootEl = document.querySelector<HTMLElement>("[data-shidai-root]");
if (!rootEl) {
  throw new Error("missing shidai root element");
}

createRoot(rootEl).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>
  </StrictMode>,
);
