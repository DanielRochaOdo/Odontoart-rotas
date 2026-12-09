import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { ChevronRight, Ellipsis, LoaderCircle, LogOut, Moon, Settings, Sun, X, type LucideIcon } from "lucide-react";
import "./mobile-navigation.css";

type MobileNavigationProps = {
  items: Array<{ label: string; to: string; icon: LucideIcon }>;
  moreItems: Array<{ label: string; to: string; icon: LucideIcon; badge?: string }>;
  menu: "settings" | "more";
  theme: "light" | "dark";
  onToggleTheme: () => void;
  onSignOut: () => Promise<void>;
};

export default function MobileNavigation({ items, moreItems, menu, theme, onToggleTheme, onSignOut }: MobileNavigationProps) {
  const { pathname } = useLocation();
  const settingsRef = useRef<HTMLDialogElement>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState<string | null>(null);
  const isMoreMenu = menu === "more";
  const isMoreRoute = moreItems.some((item) => item.to === pathname);
  const menuTitle = isMoreMenu ? "Mais opções" : "Configurações";

  useEffect(() => {
    settingsRef.current?.close();
  }, [pathname]);

  useEffect(() => {
    const desktop = window.matchMedia("(min-width: 768px)");
    const closeOnDesktop = () => {
      if (desktop.matches) settingsRef.current?.close();
    };
    desktop.addEventListener("change", closeOnDesktop);
    return () => desktop.removeEventListener("change", closeOnDesktop);
  }, []);

  const handleSignOut = async () => {
    if (signingOut) return;
    setSigningOut(true);
    setSignOutError(null);
    try {
      await onSignOut();
    } catch (error) {
      console.error("MOBILE_SIGN_OUT_ERROR", error);
      setSignOutError(`Não foi possível sair: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setSigningOut(false);
    }
  };

  return (
    <>
      <nav className={`app-mobile-nav ${isMoreMenu ? "app-mobile-nav--more" : ""} md:hidden`} aria-label="Navegação móvel">
        {items.map(({ label, to, icon: Icon }) => (
          <Link
            key={to}
            to={to}
            className="app-mobile-nav-item"
            aria-current={pathname === to || (to === "/dashboard" && pathname === "/") ? "page" : undefined}
          >
            <Icon size={21} aria-hidden="true" />
            <span>{label}</span>
          </Link>
        ))}
        <button
          type="button"
          className="app-mobile-nav-item"
          aria-haspopup="dialog"
          aria-controls="app-mobile-menu"
          aria-expanded={settingsOpen}
          data-active={settingsOpen || isMoreRoute}
          onClick={() => {
            settingsRef.current?.showModal();
            setSettingsOpen(true);
          }}
        >
          {isMoreMenu ? <Ellipsis size={21} aria-hidden="true" /> : <Settings size={21} aria-hidden="true" />}
          <span>{isMoreMenu ? "Mais" : "Config"}</span>
        </button>
      </nav>

      <dialog
        ref={settingsRef}
        id="app-mobile-menu"
        className={`app-mobile-menu ${isMoreMenu ? "app-mobile-menu--more" : ""}`}
        aria-labelledby="app-mobile-menu-title"
        onClose={() => setSettingsOpen(false)}
        onClick={(event) => {
          if (event.target === event.currentTarget) event.currentTarget.close();
        }}
      >
        <div className="app-mobile-menu-panel">
          <div className="app-mobile-menu-heading">
            <h2 id="app-mobile-menu-title">{menuTitle}</h2>
            <button type="button" className="app-mobile-menu-close" aria-label={isMoreMenu ? "Fechar menu Mais" : "Fechar configurações"} onClick={() => settingsRef.current?.close()}>
              <X size={20} aria-hidden="true" />
            </button>
          </div>
          {isMoreMenu && (
            <nav className="app-mobile-menu-links" aria-label="Outros módulos">
              {moreItems.map(({ label, to, icon: Icon, badge }) => (
                <Link key={to} to={to} className="app-mobile-menu-link" aria-current={pathname === to ? "page" : undefined} onClick={() => settingsRef.current?.close()}>
                  <Icon size={20} aria-hidden="true" />
                  <span className="app-mobile-menu-link-label">{label}</span>
                  {badge && <span className="app-mobile-menu-badge">{badge}</span>}
                  <ChevronRight size={16} aria-hidden="true" />
                </Link>
              ))}
            </nav>
          )}
          <div className="app-mobile-menu-actions">
            <button type="button" className="app-mobile-menu-action" onClick={onToggleTheme} aria-label={theme === "dark" ? "Ativar modo claro" : "Ativar modo escuro"}>
              {theme === "dark" ? <Sun size={20} aria-hidden="true" /> : <Moon size={20} aria-hidden="true" />}
              <span>{theme === "dark" ? "Modo claro" : "Modo escuro"}</span>
            </button>
            <button type="button" className="app-mobile-menu-action app-mobile-menu-signout" onClick={() => void handleSignOut()} disabled={signingOut} aria-busy={signingOut}>
              {signingOut ? <LoaderCircle size={20} className="animate-spin" aria-hidden="true" /> : <LogOut size={20} aria-hidden="true" />}
              <span>{signingOut ? "Saindo..." : "Sair"}</span>
            </button>
          </div>
          {signOutError && <p className="app-mobile-menu-error" role="alert">{signOutError}</p>}
        </div>
      </dialog>
    </>
  );
}
