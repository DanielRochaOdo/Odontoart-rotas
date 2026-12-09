import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { LoaderCircle, LogOut, Moon, Settings, Sun, X, type LucideIcon } from "lucide-react";
import "./vendor-mobile-navigation.css";

type VendorMobileNavigationProps = {
  items: Array<{ label: string; to: string; icon: LucideIcon }>;
  theme: "light" | "dark";
  onToggleTheme: () => void;
  onSignOut: () => Promise<void>;
};

export default function VendorMobileNavigation({ items, theme, onToggleTheme, onSignOut }: VendorMobileNavigationProps) {
  const { pathname } = useLocation();
  const settingsRef = useRef<HTMLDialogElement>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState<string | null>(null);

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
      console.error("VENDOR_MOBILE_SIGN_OUT_ERROR", error);
      setSignOutError(`Não foi possível sair: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setSigningOut(false);
    }
  };

  return (
    <>
      <nav className="vendor-mobile-nav md:hidden" aria-label="Navegação do vendedor">
        {items.map(({ label, to, icon: Icon }) => (
          <Link
            key={to}
            to={to}
            className="vendor-mobile-nav-item"
            aria-current={pathname === to || (to === "/dashboard" && pathname === "/") ? "page" : undefined}
          >
            <Icon size={21} aria-hidden="true" />
            <span>{label}</span>
          </Link>
        ))}
        <button
          type="button"
          className="vendor-mobile-nav-item"
          aria-haspopup="dialog"
          aria-controls="vendor-mobile-settings"
          aria-expanded={settingsOpen}
          onClick={() => {
            settingsRef.current?.showModal();
            setSettingsOpen(true);
          }}
        >
          <Settings size={21} aria-hidden="true" />
          <span>Config</span>
        </button>
      </nav>

      <dialog
        ref={settingsRef}
        id="vendor-mobile-settings"
        className="vendor-mobile-settings"
        aria-labelledby="vendor-mobile-settings-title"
        onClose={() => setSettingsOpen(false)}
        onClick={(event) => {
          if (event.target === event.currentTarget) event.currentTarget.close();
        }}
      >
        <div className="vendor-mobile-settings-panel">
          <div className="vendor-mobile-settings-heading">
            <h2 id="vendor-mobile-settings-title">Configurações</h2>
            <button type="button" className="vendor-mobile-settings-close" aria-label="Fechar configurações" onClick={() => settingsRef.current?.close()}>
              <X size={20} aria-hidden="true" />
            </button>
          </div>
          <button type="button" className="vendor-mobile-settings-action" onClick={onToggleTheme} aria-label={theme === "dark" ? "Ativar modo claro" : "Ativar modo escuro"}>
            {theme === "dark" ? <Sun size={20} aria-hidden="true" /> : <Moon size={20} aria-hidden="true" />}
            <span>{theme === "dark" ? "Modo claro" : "Modo escuro"}</span>
          </button>
          <button type="button" className="vendor-mobile-settings-action vendor-mobile-settings-signout" onClick={() => void handleSignOut()} disabled={signingOut} aria-busy={signingOut}>
            {signingOut ? <LoaderCircle size={20} className="animate-spin" aria-hidden="true" /> : <LogOut size={20} aria-hidden="true" />}
            <span>{signingOut ? "Saindo..." : "Sair"}</span>
          </button>
          {signOutError && <p className="vendor-mobile-settings-error" role="alert">{signOutError}</p>}
        </div>
      </dialog>
    </>
  );
}
