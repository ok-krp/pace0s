import { useEffect, useState } from "react";
import { useServerFn } from "@tanstack/react-start";
import { Cpu, RefreshCw, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { getAiLocalSources, saveAiLocalSource } from "@/lib/ai-local-preferences.functions";
import {
  getLocalAiProfile,
  getLocalAiSettings,
  localAiSupported,
  setLocalAiEnabled,
  setLocalAiSettings,
  testLocalAiConnection,
} from "@/lib/local-ai";

export function AiLocalModeSettings() {
  const load = useServerFn(getAiLocalSources);
  const save = useServerFn(saveAiLocalSource);
  const [coachLocal, setCoachLocal] = useState(false);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [baseUrl, setBaseUrl] = useState("http://127.0.0.1:11434");
  const [model, setModel] = useState("qwen3.5:9b");
  const [connectionMessage, setConnectionMessage] = useState("Connexion locale non testée.");

  useEffect(() => {
    const settings = getLocalAiSettings();
    setBaseUrl(settings.baseUrl);
    setModel(settings.model);
    void load().then((value) => {
      setCoachLocal(value.coach);
      setLocalAiEnabled(value.coach);
    }).catch(() => toast.error("Impossible de charger le mode IA local"));
  }, [load]);

  const test = async () => {
    setTesting(true);
    try {
      setLocalAiSettings({ baseUrl, model });
      const result = await testLocalAiConnection();
      setConnectionMessage(result.message);
      if (!result.ok) throw new Error(result.message);
      toast.success(result.message);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Connexion Ollama impossible.";
      setConnectionMessage(message);
      toast.error(message);
    } finally {
      setTesting(false);
    }
  };

  const toggleCoach = async (enabled: boolean) => {
    setBusy(true);
    try {
      if (enabled) {
        setLocalAiSettings({ baseUrl, model });
        const result = await testLocalAiConnection();
        setConnectionMessage(result.message);
        if (!result.ok) throw new Error(result.message);
      }
      await save({ data: { agentType: "coach", enabled } });
      setCoachLocal(enabled);
      setLocalAiEnabled(enabled);
      toast.success(enabled ? "Coach IA local activé." : "Coach IA local désactivé.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Impossible de modifier le mode IA");
    } finally {
      setBusy(false);
    }
  };

  const saveLocalSettings = () => {
    try {
      setLocalAiSettings({ baseUrl, model });
      toast.success("Configuration Ollama enregistrée sur cet appareil.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Configuration locale invalide.");
    }
  };

  return (
    <div className="space-y-4 pt-4 border-t border-border">
      <div className="flex items-start gap-3">
        <Cpu className="size-4 mt-0.5 text-primary" />
        <div>
          <div className="font-medium">IA locale — Ollama</div>
          <div className="text-xs text-muted-foreground">
            Le modèle tourne sur ce PC. Les requêtes Coach/BUILD prises en charge et l’analyse photo Nutrition sont envoyées directement à Ollama, sans Vercel AI Gateway et sans clé API cloud.
          </div>
        </div>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="space-y-1.5">
          <span className="text-xs text-muted-foreground">Adresse Ollama locale</span>
          <Input value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} placeholder="http://127.0.0.1:11434" autoComplete="off" />
        </label>
        <label className="space-y-1.5">
          <span className="text-xs text-muted-foreground">Modèle local</span>
          <Input value={model} onChange={(event) => setModel(event.target.value)} placeholder="qwen3.5:9b" autoComplete="off" />
        </label>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" variant="outline" onClick={saveLocalSettings}>Enregistrer la configuration</Button>
        <Button type="button" size="sm" onClick={() => void test()} disabled={testing}>
          {testing ? <><RefreshCw className="size-3.5 mr-1 animate-spin" />Test en cours…</> : "Tester Ollama"}
        </Button>
      </div>
      <div className="rounded-xl bg-muted/50 px-3 py-2 text-xs text-muted-foreground" role="status">
        <div className="font-medium text-foreground">{connectionMessage}</div>
        <div className="mt-1">Profil : {localAiSupported() ? getLocalAiProfile() : "navigateur indisponible"} · Modèle conseillé : Qwen 3.5 9B (vision + texte).</div>
      </div>
      <div className="rounded-xl border border-border/70 p-3 text-xs text-muted-foreground space-y-2">
        <div className="flex items-center gap-2 font-medium text-foreground"><ShieldCheck className="size-4 text-primary" />Connexion locale sécurisée</div>
        <p>Ollama doit être démarré sur le PC. Le navigateur doit être autorisé dans OLLAMA_ORIGINS. Le script configure uniquement l’origine Preview Pace stable et ne désactive pas la protection CORS globalement.</p>
        <code className="block rounded-lg bg-background p-2 break-all">powershell -ExecutionPolicy Bypass -File .\scripts\configure-ollama-for-pace.ps1</code>
        <p>Après le changement d’origine, quitte puis relance Ollama depuis la zone de notification Windows.</p>
      </div>
      <div className="flex items-center justify-between gap-4 py-3 border-t border-border/60">
        <div>
          <div className="text-sm font-medium">Coach IA local</div>
          <div className="text-xs text-muted-foreground">{coachLocal ? "Local — sans facturation Gateway" : "Désactivé — source cloud sélectionnée"}</div>
        </div>
        <Switch checked={coachLocal} onCheckedChange={(checked) => void toggleCoach(checked)} disabled={busy || !localAiSupported()} />
      </div>
      <p className="text-[11px] text-muted-foreground">
        Le texte envoyé au modèle et les photos de repas sont traités par Ollama sur ce PC. Pour permettre la synchronisation, l’historique des conversations, les analyses structurées et les repas que tu confirmes restent enregistrés dans Pace/Supabase selon les autorisations du compte. Les actions serveur (création de tâches, modification de plusieurs modules) ne sont pas exécutées en mode local et ne basculent jamais silencieusement vers le Cloud.
      </p>
    </div>
  );
}
