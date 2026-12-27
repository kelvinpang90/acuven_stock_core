import { LangProvider, useLang } from "./lib/lang";

/** 占位：路由、外壳与登录页在 CORE-TASK-133。 */
function Placeholder() {
  const { t } = useLang();
  return <p>{t({ zh: "Stock Core 后台正在建设中。", en: "Stock Core Admin is not built yet." })}</p>;
}

export default function App() {
  return (
    <LangProvider>
      <Placeholder />
    </LangProvider>
  );
}
