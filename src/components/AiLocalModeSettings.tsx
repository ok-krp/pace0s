import { useEffect, useState } from "react";
import { Cpu, RefreshCw, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import {
  getLocalAiProfile,
  getLocalAiSettings,
  isLocalAiEnabled,
  localAiSupported,
  setLocalAiEnabled,
  setLocalAiSettings,
  testLocalAiConnection,
} from "@/lib/local-ai";

export function AiLocalModeSettings() {
  const [coachLocal, setCoachLocal] = useState(false);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [baseUrl, setBaseUrl] = useState("http://127.0.0.1:11434");
  const [model, setModel] = useState("qwen3.5:9b");
  const [connectionMessage, setConnectionMessage] = useState("Connexion locale non testée.");
  const [paceOrigin, setPaceOrigin] = useState("");

  useEffect(() => {
    const settings = getLocalAiSettings();
    setBaseUrl(settings.baseUrl);
    setModel(settings.model);
    setCoachLocal(isLocalAiEnabled("coach"));
    setPaceOrigin(window.location.origin);
  }, []);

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
      setLocalAiEnabled(enabled, "coach");
      setCoachLocal(enabled);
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
            Le modèle Qwen tourne sur ton PC. Depuis ce PC, utilise 127.0.0.1. Depuis ton téléphone sur le même Wi-Fi privé, configure son adresse IP privée du PC et active le mode LAN facultatif ci-dessous. Les requêtes prises en charge et l’analyse photo Nutrition vont directement à Ollama, sans Vercel AI Gateway.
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
        <p><b>Sur le PC :</b> lance la commande standard pour autoriser l'origine exacte de ce Preview dans OLLAMA_ORIGINS. Ollama reste accessible uniquement sur le PC.</p>
        <code className="block rounded-lg bg-background p-2 break-all">{`powershell -ExecutionPolicy Bypass -File .\\scripts\\configure-ollama-for-pace.ps1 -PaceOrigin "${paceOrigin || "https://VOTRE-PREVIEW.vercel.app"}"`}</code>
        <p><b>Sur le téléphone :</b> seulement si le PC et le téléphone sont sur le même Wi-Fi privé de confiance, relance la commande ci-dessus dans PowerShell administrateur avec <code>-AllowLan</code>. Le script limite le pare-feu Windows au profil Privé et à LocalSubnet ; il affiche ensuite les IP privées du PC. Sur le téléphone, saisis <code>http://IP_PRIVEE_DU_PC:11434</code> dans « Adresse Ollama locale », enregistre, teste puis active Coach IA local.</p>
        <p className="text-amber-700 dark:text-amber-300"><b>Limite de sécurité :</b> l'API Ollama ne possède pas d'authentification intégrée. Le mode LAN expose donc l'API aux appareils du sous-réseau privé autorisé. N'active pas ce mode sur un Wi-Fi public ou non fiable et ne redirige jamais le port 11434 sur ton routeur. Pour revenir au mode PC uniquement, relance le script sans <code>-AllowLan</code> dans PowerShell administrateur.</p>
        <p>Au premier test, Chrome ou Edge peut afficher une invite « Accès au réseau local » : autorise-la pour Pace. Après tout changement, quitte complètement Ollama depuis la zone de notification Windows, puis relance-le.</p>
      </div>
      <div className="flex items-center justify-between gap-4 py-3 border-t border-border/60">
        <div>
          <div className="text-sm font-medium">Coach IA local</div>
          <div className="text-xs text-muted-foreground">{coachLocal ? "Local — sans facturation Gateway" : "Désactivé — source cloud sélectionnée"}</div>
        </div>
        <Switch checked={coachLocal} onCheckedChange={(checked) => void toggleCoach(checked)} disabled={busy || !localAiSupported()} />
      </div>
      <p className="text-[11px] text-muted-foreground">
        Le réglage local est enregistré uniquement sur cet appareil : le PC doit avoir Ollama actif et autoriser l’origine Pace affichée. Le texte et les photos de repas sont traités par Ollama sur ce PC. Pour permettre la synchronisation, l’historique des conversations, les analyses structurées et les repas que tu confirmes restent enregistrés dans Pace/Supabase selon les autorisations du compte. Les actions serveur (création de tâches, modification de plusieurs modules) ne sont pas exécutées en mode local et ne basculent jamais silencieusement vers le Cloud.
      </p>
    </div>
  );
}
