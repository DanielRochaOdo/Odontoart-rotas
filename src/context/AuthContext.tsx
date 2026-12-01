/* eslint-disable react-refresh/only-export-components */
import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { getNativeApi, NativeApiError, postNativeApi } from "../lib/nativeApi";
import type { UserRole } from "../types/roles";

export type Profile = {
  id: string;
  user_id: string;
  role: UserRole;
  display_name: string | null;
  nome?: string | null;
  is_inactive: boolean;
  can_access_pre_cadastro?: boolean;
  can_access_next_route_dashboard: boolean | null;
  created_at: string;
};

export type AuthSession = {
  access_token: null;
  user: {
    id: string;
    email: string | null;
    user_metadata: { display_name: string | null; nome: string | null };
  };
};

type AuthResponse = {
  session: AuthSession | null;
  profile: Profile | null;
};

type AuthContextValue = {
  session: AuthSession | null;
  profile: Profile | null;
  profileError: string | null;
  accessDeniedMessage: string | null;
  role: UserRole | null;
  loading: boolean;
  signIn: (email: string, password: string) => Promise<{ error?: string }>;
  signOut: () => Promise<void>;
  refreshProfile: () => Promise<void>;
};

const AuthContext = createContext<AuthContextValue | undefined>(undefined);
const PROFILE_LOAD_ERROR = "Nao foi possivel carregar sua sessao. Atualize a pagina ou contate a supervisao.";

const describeAuthError = (error: unknown) => {
  if (error instanceof NativeApiError) return error.message;
  return error instanceof Error ? error.message : String(error);
};

const isExpiredSession = (error: unknown) =>
  error instanceof NativeApiError && error.status === 401 && error.code === "SESSION_INVALID";

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [session, setSession] = useState<AuthSession | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [profileError, setProfileError] = useState<string | null>(null);
  const [accessDeniedMessage, setAccessDeniedMessage] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const loadSession = async () => {
    try {
      const result = await getNativeApi<AuthResponse>("/api/auth/session");
      setSession(result.session);
      setProfile(result.profile);
      setProfileError(null);
      setAccessDeniedMessage(null);
    } catch (error) {
      if (isExpiredSession(error)) {
        setSession(null);
        setProfile(null);
        setProfileError(null);
        setAccessDeniedMessage(null);
        return;
      }
      setProfileError(`${PROFILE_LOAD_ERROR} (${describeAuthError(error)})`);
      throw error;
    }
  };

  useEffect(() => {
    let mounted = true;
    void getNativeApi<AuthResponse>("/api/auth/session")
      .then((result) => {
        if (!mounted) return;
        setSession(result.session);
        setProfile(result.profile);
        setProfileError(null);
        setAccessDeniedMessage(null);
      })
      .catch((error: unknown) => {
        if (!mounted) return;
        if (isExpiredSession(error)) {
          setSession(null);
          setProfile(null);
          setProfileError(null);
          return;
        }
        setSession(null);
        setProfile(null);
        setProfileError(`${PROFILE_LOAD_ERROR} (${describeAuthError(error)})`);
      })
      .finally(() => {
        if (mounted) setLoading(false);
      });

    return () => {
      mounted = false;
    };
  }, []);

  const value = useMemo<AuthContextValue>(
    () => ({
      session,
      profile,
      profileError,
      accessDeniedMessage,
      role: profile?.role ?? null,
      loading,
      signIn: async (email, password) => {
        try {
          const result = await postNativeApi<AuthResponse>("/api/auth/login", { email, password });
          setSession(result.session);
          setProfile(result.profile);
          setProfileError(null);
          setAccessDeniedMessage(null);
          if (!result.session || !result.profile) {
            const message = "A API autenticou sem retornar uma sessao e um perfil completos.";
            setSession(null);
            setProfile(null);
            setProfileError(message);
            return { error: message };
          }
          return {};
        } catch (error) {
          const message = describeAuthError(error);
          if (error instanceof NativeApiError && error.code === "PROFILE_NOT_CONFIGURED") {
            setAccessDeniedMessage(message);
          } else if (error instanceof NativeApiError && error.code === "ACCOUNT_INACTIVE") {
            setAccessDeniedMessage(message);
          }
          return { error: message };
        }
      },
      signOut: async () => {
        await postNativeApi<void>("/api/auth/logout");
        setSession(null);
        setProfile(null);
        setProfileError(null);
        setAccessDeniedMessage(null);
      },
      refreshProfile: loadSession,
    }),
    [session, profile, profileError, accessDeniedMessage, loading],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) throw new Error("useAuth must be used inside AuthProvider");
  return context;
}
