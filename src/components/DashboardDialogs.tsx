import { useEffect, useMemo } from "react";
import { useNavigate } from "@tanstack/react-router";
import { liquidTooltipStyle } from "@/lib/chart-style";
import { motion } from "framer-motion";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { LineChart, Line, ResponsiveContainer, YAxis, Tooltip } from "recharts";
import { Ring } from "@/components/Stat";
import { lastNDays, fmtDay, todayKey, useLocalState } from "@/lib/storage";
import { formatSleepDuration } from "@/lib/sleep-format";
import { useUserGoals } from "@/hooks/use-user-goals";
import { Sparkles, TrendingUp, TrendingDown, Minus } from "lucide-react";

export type DashDialog = null | "score" | "water" | "kcal" | "sleep" | "weight" | "routine" | "work" | "workout";

type SleepEntry = { hours: number };
type Nutrition = { kcal: number; p: number; c: number; f: number };

/**
 * The dashboard is an aggregate/read-only surface.
 * A dashboard shortcut may navigate to the owning module, but it must never
 * mutate that module's data. This gives every domain one authoritative editor.
 */
export function DashboardDialogs({ open, onOpenChange, kcalActive = 0 }: { open: DashDialog; onOpenChange: (v: DashDialog) => void; kcalActive?: number }) {
  const navigate = useNavigate();
  const close = () => onOpenChange(null);

  useEffect(() => {
    if (!open || open === "score") return;
    close();
    switch (open) {
      case "water": void navigate({ to: "/water" }); break;
      case "kcal": void navigate({ to: "/nutrition" }); break;
      case "sleep": void navigate({ to: "/sleep" }); break;
      case "weight": void navigate({ to: "/body" }); break;
      case "routine": void navigate({ to: "/routine" }); break;
      case "work": void navigate({ to: "/work" }); break;
      case "workout": void navigate({ to: "/sport" }); break;
    }
  }, [open, navigate]);

  return (
    <Dialog open={open === "score"} onOpenChange={(v) => !v && close()}>
      <DialogContent className="max-w-md">
        {open === "score" && <ScoreDetails kcalActive={kcalActive} />}
      </DialogContent>
    </Dialog>
  );
}

function ScoreDetails({ kcalActive }: { kcalActive: number }) {
  const [sleep] = useLocalState<Record<string, SleepEntry>>("pace.sleep", {});
  const [water] = useLocalState<Record<string, number>>("pace.water", {});
  const [nutrition] = useLocalState<Record<string, Nutrition>>("pace.nutrition.totals", {});
  const [routines] = useLocalState<Record<string, string[]>>("pace.routine.done", {});
  const [allRoutines] = useLocalState<Array<{ id: string; name: string }>>("pace.routine.list", []);
  const [work] = useLocalState<Record<string, number>>("pace.work.minutes", {});
  const goals = useUserGoals();
  const today = todayKey();
  const days = lastNDays(7);

  const scoreSleep = (hours: number | null) => {
    if (hours == null || hours <= 0) return 0.5;
    if (hours >= 7 && hours <= 9) return 1;
    if (hours < 7) return Math.max(0, hours / 7);
    return Math.max(0, Math.min(1, 1 - (hours - 9) / 3));
  };
  const progressAt = (d: string, at = new Date()) => {
    if (d !== today) return 1;
    const midnight = new Date(at);
    midnight.setHours(0, 0, 0, 0);
    return Math.max(0.1, Math.min(1, (at.getTime() - midnight.getTime()) / 86_400_000));
  };
  const scoreAgainstExpected = (value: number | null, target: number, progress: number) => {
    if (value == null || value <= 0 || target <= 0) return 0.5;
    const expected = target * progress;
    if (expected <= 0) return 0.5;
    const ratio = value / expected;
    if (ratio >= 0.8 && ratio <= 1.2) return 1;
    if (ratio < 0.8) return Math.max(0, Math.min(1, ratio / 0.8));
    return Math.max(0, Math.min(1, 1 - ((ratio - 1.2) / 0.8)));
  };
  const routineScoreFor = (done: number, expected: number) =>
    done > 0 && expected > 0 ? Math.max(0, Math.min(1, done / expected)) : 0.5;
  const computeScore = (d: string, at = new Date()) => {
    const progress = progressAt(d, at);
    const s = sleep[d]?.hours ?? null;
    const w = water[d] ?? null;
    const k = nutrition[d]?.kcal ?? null;
    const r = (routines[d] ?? []).length;
    const wm = work[d] ?? null;
    const kcalTarget = goals.kcal + (d === today && kcalActive > 250 ? Math.round(kcalActive * 0.6) : 0);
    const expectedRoutine = allRoutines.length * progress;
    return Math.round(
      scoreSleep(s) * 25 +
      scoreAgainstExpected(w, goals.waterMl, progress) * 20 +
      scoreAgainstExpected(k, kcalTarget, progress) * 20 +
      routineScoreFor(r, expectedRoutine) * 20 +
      scoreAgainstExpected(wm, 240, progress) * 15,
    );
  };

  const todayScore = computeScore(today, new Date());
  const history = days.map((d) => ({ day: fmtDay(d).slice(0, 3), score: computeScore(d) }));
  const avg = Math.round(history.reduce((a, b) => a + b.score, 0) / history.length);
  const trend = todayScore - avg;

  const parts = useMemo(() => {
    const s = sleep[today]?.hours ?? 0;
    const w = water[today] ?? 0;
    const k = nutrition[today]?.kcal ?? 0;
    const r = (routines[today] ?? []).length;
    const wm = work[today] ?? 0;
    return [
      { key: "sommeil", label: "Sommeil", pts: Math.round(scoreSleep(s) * 25), max: 25, detail: `${formatSleepDuration(s)} / 8h` },
      { key: "eau", label: "Hydratation", pts: Math.round(scoreAgainstExpected(w, goals.waterMl, progressAt(today)) * 20), max: 20, detail: `${(w / 1000).toFixed(1)}L / ${(goals.waterMl / 1000).toFixed(1)}L` },
      { key: "kcal", label: "Nutrition", pts: Math.round(scoreAgainstExpected(k, goals.kcal + (kcalActive > 250 ? Math.round(kcalActive * 0.6) : 0), progressAt(today)) * 20), max: 20, detail: `${k} / ${goals.kcal + (kcalActive > 250 ? Math.round(kcalActive * 0.6) : 0)} kcal` },
      { key: "routine", label: "Routine", pts: Math.round(routineScoreFor(r, allRoutines.length * progressAt(today)) * 20), max: 20, detail: `${r} / ${Math.max(allRoutines.length, 1)}` },
      { key: "focus", label: "Focus", pts: Math.round(scoreAgainstExpected(wm, 240, progressAt(today)) * 15), max: 15, detail: `${Math.floor(wm / 60)}h ${wm % 60}m / 4h` },
    ];
  }, [sleep, water, nutrition, routines, work, allRoutines, goals, today, kcalActive]);

  const suggestions = parts.filter((p) => p.pts < p.max).sort((a, b) => (b.max - b.pts) - (a.max - a.pts)).slice(0, 3).map((p) => {
    const map: Record<string, string> = {
      sommeil: `Vise 8h de sommeil ce soir pour +${p.max - p.pts} pts`,
      eau: `Bois encore ${Math.max(0, goals.waterMl - (water[today] ?? 0))} ml d'eau`,
      kcal: `Il reste environ ${Math.max(0, Math.round((goals.kcal + (kcalActive > 250 ? Math.round(kcalActive * 0.6) : 0)) * progressAt(today)) - (nutrition[today]?.kcal ?? 0))} kcal à l’objectif attendu à cette heure`,
      routine: `Complète tes routines pour +${p.max - p.pts} pts`,
      focus: `Ajoute une session de focus (+${p.max - p.pts} pts)`,
    };
    return { key: p.key, text: map[p.key] };
  });

  const TrendIcon = trend > 0 ? TrendingUp : trend < 0 ? TrendingDown : Minus;

  return (
    <>
      <DialogHeader><DialogTitle className="font-display flex items-center gap-2"><Sparkles className="size-5 text-primary" /> Score quotidien</DialogTitle><DialogDescription>Décomposition, tendance et suggestions.</DialogDescription></DialogHeader>
      <div className="flex items-center gap-5 py-2"><Ring value={todayScore} size={110} stroke={10}><div className="text-center"><div className="font-display text-3xl font-semibold">{todayScore}</div><div className="text-[10px] uppercase tracking-widest text-muted-foreground">/ 100</div></div></Ring><div className="flex-1 space-y-1"><div className="text-xs uppercase tracking-wider text-muted-foreground">Moyenne 7 j</div><div className="font-display text-2xl font-semibold">{avg}</div><div className={`text-xs font-medium flex items-center gap-1 ${trend > 0 ? "text-[color:var(--success)]" : trend < 0 ? "text-destructive" : "text-muted-foreground"}`}><TrendIcon className="size-3.5" />{trend > 0 ? `+${trend}` : trend} vs moyenne</div></div></div>
      <div className="rounded-xl bg-muted/40 p-2"><ResponsiveContainer width="100%" height={80}><LineChart data={history}><YAxis hide domain={[0, 100]} /><Tooltip contentStyle={liquidTooltipStyle} /><Line type="monotone" dataKey="score" stroke="var(--primary)" strokeWidth={2.5} dot={{ r: 3, fill: "var(--primary)" }} /></LineChart></ResponsiveContainer></div>
      <div className="space-y-2 pt-2">{parts.map((p) => { const pct = (p.pts / p.max) * 100; return <div key={p.key}><div className="flex justify-between text-xs mb-1"><span className="font-medium">{p.label}</span><span className="text-muted-foreground">{p.pts}/{p.max} · {p.detail}</span></div><div className="h-1.5 rounded-full bg-muted overflow-hidden"><motion.div initial={{ width: 0 }} animate={{ width: `${pct}%` }} transition={{ duration: 0.7 }} className="h-full bg-gradient-to-r from-primary to-[color:var(--chart-2)]" /></div></div>; })}</div>
      {suggestions.length > 0 && <div className="mt-2 rounded-xl bg-primary/5 border border-primary/20 p-3"><div className="text-xs uppercase tracking-wider text-primary font-medium mb-1.5">Suggestions</div><ul className="text-sm space-y-1">{suggestions.map((s) => <li key={s.key} className="flex gap-2"><span className="text-primary">•</span><span>{s.text}</span></li>)}</ul></div>}
    </>
  );
}
