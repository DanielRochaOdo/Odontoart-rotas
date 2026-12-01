import { postNativeApi, putNativeApi } from "./nativeApi";
import type { SupervisorVisitReason } from "./supervisorVisits";

type GenerateAgendaVisitsRequest = {
  visit_date: string;
  generation_type: "VENDEDOR" | "SUPERVISOR";
  empresa_ids: string[];
  assignee_user_ids: string[];
  supervisor_reasons: { empresa_id: string; reason: SupervisorVisitReason }[];
};

type GenerateAgendaVisitsResponse = {
  generated_visits: number;
  routes: number;
  companies: number;
};

export const generateAgendaVisits = (request: GenerateAgendaVisitsRequest) =>
  postNativeApi<GenerateAgendaVisitsResponse>("/api/agenda/visits/generate", request);

export type SaveAgendaScheduleRequest = {
  visits: Array<{
    id?: string;
    assigned_to_user_id: string;
    visit_date: string;
    perfil_visita: string | null;
    perfil_visita_opcoes: string | null;
  }>;
};

export const saveAgendaSchedule = (empresaId: string, request: SaveAgendaScheduleRequest) =>
  putNativeApi<{
    created: number;
    removed: number;
    company: { vendedor: string | null; supervisor: string | null; perfil_visita: string | null };
  }>(
    `/api/agenda/empresas/${encodeURIComponent(empresaId)}/visits`,
    request,
  );
