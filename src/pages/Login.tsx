import { useEffect, useState } from "react";
import "./login-glass-v2.css";
import { Navigate } from "react-router-dom";
import { Eye, EyeOff, ShieldCheck } from "lucide-react";
import { useAuth } from "../context/AuthContext";

export default function Login() {
  const { session, signIn, accessDeniedMessage, profileError, loading: authLoading } = useAuth();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isDarkMode, setIsDarkMode] = useState(() =>
    typeof document !== "undefined" ? document.documentElement.classList.contains("dark") : false,
  );

  useEffect(() => {
    const syncTheme = () =>
      setIsDarkMode(document.documentElement.classList.contains("dark"));
    syncTheme();
    window.addEventListener("odontoart-theme-changed", syncTheme);
    window.addEventListener("storage", syncTheme);
    return () => {
      window.removeEventListener("odontoart-theme-changed", syncTheme);
      window.removeEventListener("storage", syncTheme);
    };
  }, []);

  if (session && !authLoading && !accessDeniedMessage) {
    return <Navigate to="/" replace />;
  }

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setLoading(true);
    setError(null);
    try {
      const result = await signIn(email, password);
      if (result.error) {
        setError(result.error);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "Erro ao realizar login.";
      setError(message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <main className={`rotas-login-v2${isDarkMode ? " rotas-login-v2--dark" : ""}`}>
      <div className="rotas-login-v2-layout">
        <div className="rotas-login-v2-shell">
          <section className="rotas-login-v2-brand" aria-label="Sobre o Agenda+ Rotas">
            <div className="rotas-login-v2-brand-lockup">
              <img
                className="rotas-login-v2-brand-mark"
                src="/favicon-pin.svg"
                alt=""
                width="40"
                height="40"
              />
              <span className="rotas-login-v2-brand-name">
                <span>Odontoart</span>
                <strong>Agenda + Rotas</strong>
              </span>
            </div>

            <div className="rotas-login-v2-brand-message">
              <p className="rotas-login-v2-eyebrow">Operação comercial</p>
              <h1 className="rotas-login-v2-title">
                Planeje o dia.
                <span>Conecte cada visita.</span>
              </h1>
              <p className="rotas-login-v2-copy">
                Organize agendas, acompanhe visitas e mantenha sua equipe em movimento em um só lugar.
              </p>
            </div>

            <div className="rotas-login-v2-route-art" aria-hidden="true">
              <svg viewBox="0 0 460 180" fill="none" preserveAspectRatio="xMidYMid meet">
                <path className="rotas-login-v2-route-shadow" d="M28 136C93 136 82 48 154 48s63 85 131 85 69-78 147-78" />
                <path className="rotas-login-v2-route-line" d="M28 136C93 136 82 48 154 48s63 85 131 85 69-78 147-78" />
                <circle className="rotas-login-v2-route-stop" cx="28" cy="136" r="8" />
                <circle className="rotas-login-v2-route-stop" cx="154" cy="48" r="8" />
                <circle className="rotas-login-v2-route-stop" cx="285" cy="133" r="8" />
                <circle className="rotas-login-v2-route-stop rotas-login-v2-route-stop--active" cx="432" cy="55" r="10" />
                <circle className="rotas-login-v2-route-pulse" cx="432" cy="55" r="17" />
              </svg>
              <span className="rotas-login-v2-route-caption">Cada visita, no caminho certo</span>
            </div>

            <div className="rotas-login-v2-security-note">
              <ShieldCheck size={17} strokeWidth={1.8} aria-hidden="true" />
              <span>Acesso exclusivo para a equipe Odontoart</span>
            </div>
          </section>

          <section className="rotas-login-v2-auth" aria-labelledby="login-title">
            <div className="rotas-login-v2-auth-heading">
              <p className="rotas-login-v2-eyebrow">Acesso seguro</p>
              <h2 id="login-title">Boas-vindas</h2>
              <p>Entre com seu e-mail corporativo para continuar.</p>
            </div>

            <form onSubmit={handleSubmit} className="rotas-login-v2-form">
              <label className="rotas-login-v2-label" htmlFor="login-email">
                E-mail corporativo
                <input
                  id="login-email"
                  type="email"
                  autoComplete="username"
                  value={email}
                  onChange={(event) => setEmail(event.target.value)}
                  className="rotas-login-v2-input"
                  placeholder="nome@odontoart.com.br"
                  required
                />
              </label>

              <label className="rotas-login-v2-label" htmlFor="login-password">
                Senha
                <span className="rotas-login-v2-password-field">
                  <input
                    id="login-password"
                    type={showPassword ? "text" : "password"}
                    autoComplete="current-password"
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    className="rotas-login-v2-input"
                    placeholder="Digite sua senha"
                    required
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((current) => !current)}
                    aria-label={showPassword ? "Ocultar senha" : "Mostrar senha"}
                    aria-pressed={showPassword}
                    className="rotas-login-v2-password-toggle"
                  >
                    {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
                  </button>
                </span>
              </label>

              {accessDeniedMessage || profileError || error ? (
                <p className="rotas-login-v2-error" role="alert">
                  {accessDeniedMessage ?? profileError ?? error}
                </p>
              ) : null}

              <button type="submit" disabled={loading} className="rotas-login-v2-submit">
                {loading ? "Entrando..." : "Entrar na plataforma"}
                <span aria-hidden="true">→</span>
              </button>
            </form>

            <p className="rotas-login-v2-help">
              Precisa de acesso? <span>Fale com a supervisão comercial.</span>
            </p>
          </section>
        </div>
        <p className="rotas-login-v2-footer">Odontoart <span>·</span> Plataforma interna</p>
      </div>
    </main>
  );
}
