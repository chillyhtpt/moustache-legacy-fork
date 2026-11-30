import {
  AlertCircle,
  ArrowLeft,
  ArrowUpCircle,
  CheckCircle2,
  Clock,
  Download,
  ExternalLink,
  History,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import {
  checkForUpdates,
  downloadUpdate,
  errorMessage,
  EVENTS,
  fetchGithubReleases,
  getAppInfo,
  getUpdateStatus,
  installUpdate,
  openReleaseUrl,
  type GithubRelease,
  type UpdateStatusSnapshot,
} from "@/lib/ipc";
import { IS_WINDOWS } from "@/lib/platform";
import { useTauriEvent } from "@/lib/useTauriEvent";
import { cn } from "@/lib/utils";
import { RELEASES_CATALOG } from "./releaseCatalog";
import type { ReleaseVersion, UpdateChannel, UpdateState } from "./types";

interface UpgradeManagerPageProps {
  onBack?: () => void;
  onClose?: () => void;
  autoCheckOnMount?: boolean;
}

function compareSemver(a: string, b: string): number {
  const pa = a
    .replace(/^v/, "")
    .split(".")
    .map((n) => Number.parseInt(n, 10) || 0);
  const pb = b
    .replace(/^v/, "")
    .split(".")
    .map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da !== db) return da - db;
  }
  return 0;
}

function formatMb(bytes: number): string {
  if (!bytes || bytes <= 0) return "—";
  return `${(bytes / 1_048_576).toFixed(1)} MB`;
}

function pickInstallerUrl(rel: GithubRelease): { url?: string; size?: number } {
  const assets = rel.assets;
  const isMac = !IS_WINDOWS && navigator.platform.toLowerCase().includes("mac");
  const isLinux = !IS_WINDOWS && !isMac;
  const preferred = assets.find((asset) => {
    const lower = asset.name.toLowerCase();
    if (IS_WINDOWS) return lower.endsWith(".exe");
    if (isMac) return lower.endsWith(".dmg");
    if (isLinux) return lower.endsWith(".appimage") || lower.endsWith(".deb");
    return false;
  });
  return preferred ? { url: preferred.downloadUrl, size: preferred.size } : { url: rel.htmlUrl };
}

function toReleaseVersion(rel: GithubRelease, currentVersion: string): ReleaseVersion {
  const picked = pickInstallerUrl(rel);
  const lines = rel.body
    .split("\n")
    .map((line) => line.replace(/^[-*]\s+/, "").trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"))
    .slice(0, 5);
  return {
    version: rel.version,
    releaseDate: rel.publishedAt || "—",
    channel: rel.prerelease ? "beta" : "stable",
    title: rel.name,
    highlights: lines.length > 0 ? lines : [rel.name],
    changelog: rel.body || rel.name,
    isCurrent: compareSemver(rel.version, currentVersion) === 0,
    downloadSize: picked.size ? formatMb(picked.size) : "GitHub Release",
    htmlUrl: rel.htmlUrl,
    ...(picked.url ? { installerUrl: picked.url } : {}),
  };
}

function deriveUiState(snapshot: UpdateStatusSnapshot | null): UpdateState {
  if (!snapshot) return "idle";
  switch (snapshot.status) {
    case "checking":
      return "checking";
    case "available":
      return "available";
    case "downloading":
      return "downloading";
    case "ready":
      return "ready";
    case "restarting":
      return "restarting";
    case "unconfigured":
    case "idle":
      if (snapshot.error) return "error";
      if (snapshot.upToDate) return "upToDate";
      return "idle";
  }
}

export function UpgradeManagerPage({
  onBack,
  onClose,
  autoCheckOnMount = false,
}: UpgradeManagerPageProps = {}) {
  const [channel, setChannel] = useState<UpdateChannel>("stable");
  const [snapshot, setSnapshot] = useState<UpdateStatusSnapshot | null>(null);
  const [installedVersion, setInstalledVersion] = useState<string>(
    () => RELEASES_CATALOG[0]?.version ?? "1.2.0",
  );
  const [githubReleases, setGithubReleases] = useState<GithubRelease[] | null>(null);
  const [manualChecking, setManualChecking] = useState(false);
  const [selectedVersionId, setSelectedVersionId] = useState<string | null>(null);
  const [autoCheck, setAutoCheck] = useState(true);
  const [autoDownload, setAutoDownload] = useState(false);
  const [frequency, setFrequency] = useState("6h");
  const [actionError, setActionError] = useState<string | null>(null);
  const autoCheckedRef = useRef(false);

  const currentVersion = snapshot?.currentVersion ?? installedVersion;

  const releases = useMemo<ReleaseVersion[]>(() => {
    const base: ReleaseVersion[] =
      githubReleases && githubReleases.length > 0
        ? githubReleases.map((rel) => toReleaseVersion(rel, currentVersion))
        : RELEASES_CATALOG.map((rel) => ({
            ...rel,
            isCurrent: compareSemver(rel.version, currentVersion) === 0,
          }));
    const filtered = channel === "stable" ? base.filter((r) => r.channel === "stable") : base;
    return filtered.length > 0 ? filtered : base;
  }, [githubReleases, currentVersion, channel]);

  const selectedVersion =
    releases.find((r) => r.version === selectedVersionId) ?? releases[0] ?? RELEASES_CATALOG[0]!;
  const latestRelease = releases[0];
  const githubNewer =
    latestRelease !== undefined && compareSemver(latestRelease.version, currentVersion) > 0
      ? latestRelease
      : null;

  const loadReleases = useCallback(async () => {
    try {
      const list = await fetchGithubReleases();
      setGithubReleases(list);
    } catch {
      // Offline or rate-limited: fallback catalog remains visible.
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    getAppInfo()
      .then((info) => {
        if (!cancelled) setInstalledVersion(info.version);
      })
      .catch(() => undefined);
    getUpdateStatus()
      .then((status) => {
        if (!cancelled) {
          setSnapshot(status);
          if (
            autoCheckOnMount &&
            !autoCheckedRef.current &&
            status.configured &&
            status.status === "idle"
          ) {
            autoCheckedRef.current = true;
            void checkForUpdates(false)
              .then((next) => {
                if (!cancelled) setSnapshot(next);
              })
              .catch(() => undefined);
          }
        }
      })
      .catch(() => undefined);
    fetchGithubReleases()
      .then((list) => {
        if (!cancelled) setGithubReleases(list);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [autoCheckOnMount]);

  useTauriEvent<UpdateStatusSnapshot>(EVENTS.updateStatus, (next) => {
    setSnapshot(next);
    setManualChecking(false);
  });

  const updateState: UpdateState = manualChecking ? "checking" : deriveUiState(snapshot);
  const downloadProgress =
    snapshot && snapshot.totalBytes && snapshot.totalBytes > 0
      ? Math.min(100, Math.round((snapshot.downloadedBytes / snapshot.totalBytes) * 100))
      : snapshot?.status === "ready"
        ? 100
        : 0;

  const handleCheckUpdates = () => {
    setActionError(null);
    setManualChecking(true);
    void Promise.allSettled([
      checkForUpdates(autoDownload).then((next) => setSnapshot(next)),
      loadReleases(),
    ]).finally(() => setManualChecking(false));
  };

  const handleDownloadUpdate = () => {
    setActionError(null);
    void downloadUpdate()
      .then(setSnapshot)
      .catch((err: unknown) => setActionError(errorMessage(err)));
  };

  const handleRestartToUpdate = () => {
    setActionError(null);
    void installUpdate()
      .then(setSnapshot)
      .catch((err: unknown) => setActionError(errorMessage(err)));
  };

  const handleOpenExternal = (url: string) => {
    void openReleaseUrl(url).catch((err: unknown) => setActionError(errorMessage(err)));
  };

  const availableVersion = snapshot?.availableVersion ?? githubNewer?.version;
  const effectiveError = actionError ?? snapshot?.error ?? null;

  return (
    <div className="flex h-full flex-col p-6 overflow-y-auto">
      {/* Header */}
      <div className="mb-6 flex flex-wrap items-center justify-between gap-4 border-b border-border/60 pb-5">
        <div className="flex items-center gap-3">
          {(onBack || onClose) && (
            <Button
              variant="outline"
              size="sm"
              onClick={onBack ?? onClose}
              className="gap-1.5 text-xs text-muted-foreground hover:text-foreground cursor-pointer"
              aria-label="Back to previous page"
            >
              <ArrowLeft className="size-4" />
              Back
            </Button>
          )}
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-foreground flex items-center gap-2.5">
              <ArrowUpCircle className="size-6 text-brand" />
              Upgrade Manager
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">
              Check for signed GitHub updates, review release notes, and install new versions
              in-app.
            </p>
          </div>
        </div>
        <div className="flex items-center gap-3">
          <label htmlFor="update-channel" className="text-xs text-muted-foreground">
            Release Channel:
          </label>
          <select
            id="update-channel"
            value={channel}
            onChange={(e) => setChannel(e.target.value as UpdateChannel)}
            className="rounded-md border border-input bg-background px-3 py-1.5 text-xs text-foreground font-medium"
          >
            <option value="stable">Stable (Official)</option>
            <option value="beta">Beta (Pre-releases)</option>
          </select>
          {onClose && (
            <Button
              variant="ghost"
              size="icon"
              onClick={onClose}
              className="size-8 text-muted-foreground hover:text-foreground cursor-pointer"
              aria-label="Close"
            >
              <X className="size-4" />
            </Button>
          )}
        </div>
      </div>

      {/* Status Banner */}
      <div className="mb-8 rounded-xl border border-border/80 bg-card p-5 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-4">
            <div className="rounded-xl bg-brand/10 p-3 text-brand">
              <Sparkles className="size-6" />
            </div>
            <div>
              <div className="flex items-center gap-2.5">
                <h2 className="text-lg font-bold text-foreground">Moustache v{currentVersion}</h2>
                <span className="rounded-full bg-brand/15 text-brand px-2.5 py-0.5 text-xs font-semibold">
                  Installed
                </span>
                <span className="text-xs text-muted-foreground font-mono">Channel: {channel}</span>
              </div>
              <p className="text-xs text-muted-foreground mt-1 flex items-center gap-2">
                <ShieldCheck className="size-3.5 text-emerald-500" />
                Signed GitHub release updater • Minisign signature verified
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {(updateState === "idle" || updateState === "error") && (
              <Button
                onClick={handleCheckUpdates}
                className="gap-2 bg-brand text-brand-foreground hover:bg-brand/90 cursor-pointer"
              >
                <RefreshCw className="size-4" />
                Check for Updates
              </Button>
            )}

            {updateState === "checking" && (
              <Button disabled variant="outline" className="gap-2">
                <RefreshCw className="size-4 animate-spin text-brand" />
                Checking for updates...
              </Button>
            )}

            {updateState === "upToDate" && !githubNewer && (
              <div className="flex items-center gap-2">
                <span className="flex items-center gap-1.5 text-xs font-medium text-emerald-500">
                  <CheckCircle2 className="size-4" />
                  Up to date
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={handleCheckUpdates}
                  className="text-xs h-8 cursor-pointer"
                >
                  Check Again
                </Button>
              </div>
            )}

            {(updateState === "available" || (updateState === "upToDate" && githubNewer)) && (
              <div className="flex items-center gap-2.5">
                {snapshot?.status === "available" ? (
                  <Button
                    onClick={handleDownloadUpdate}
                    className="gap-2 bg-brand text-brand-foreground hover:bg-brand/90 cursor-pointer"
                  >
                    <Download className="size-4" />
                    Download & Verify v{availableVersion}
                  </Button>
                ) : (
                  githubNewer?.installerUrl && (
                    <Button
                      onClick={() => handleOpenExternal(githubNewer.installerUrl!)}
                      className="gap-2 bg-brand text-brand-foreground hover:bg-brand/90 cursor-pointer"
                    >
                      <ExternalLink className="size-4" />
                      Download v{githubNewer.version}
                    </Button>
                  )
                )}
              </div>
            )}

            {updateState === "downloading" && (
              <div className="w-60 space-y-1.5">
                <div className="flex justify-between text-xs text-muted-foreground">
                  <span>
                    Downloading v{availableVersion} ({formatMb(snapshot?.downloadedBytes ?? 0)}
                    {snapshot?.totalBytes ? ` / ${formatMb(snapshot.totalBytes)}` : ""})
                  </span>
                  <span className="font-mono font-bold text-foreground">{downloadProgress}%</span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                  <div
                    className="h-full bg-brand transition-all duration-200"
                    style={{ width: `${downloadProgress}%` }}
                  />
                </div>
              </div>
            )}

            {updateState === "ready" && (
              <Button
                onClick={handleRestartToUpdate}
                className="gap-2 bg-emerald-600 text-white hover:bg-emerald-700 cursor-pointer"
              >
                <RotateCcw className="size-4" />
                Restart to Apply v{availableVersion}
              </Button>
            )}

            {updateState === "restarting" && (
              <Button disabled variant="outline" className="gap-2">
                <RefreshCw className="size-4 animate-spin text-emerald-500" />
                Installing & restarting...
              </Button>
            )}
          </div>
        </div>

        {/* Update Notice if Available */}
        {(updateState === "available" ||
          (githubNewer && updateState !== "ready" && updateState !== "downloading")) &&
          availableVersion && (
            <div className="mt-4 rounded-lg bg-brand/5 border border-brand/20 p-3.5 text-xs text-foreground/90 flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-start gap-2.5">
                <Sparkles className="size-4 text-brand shrink-0 mt-0.5" />
                <div>
                  <p className="font-semibold text-foreground">
                    Moustache v{availableVersion} is available!
                  </p>
                  <p className="mt-0.5 text-muted-foreground">
                    {snapshot?.releaseNotes ??
                      githubNewer?.title ??
                      "New release available from GitHub Releases."}
                  </p>
                </div>
              </div>
              {githubNewer?.installerUrl && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => handleOpenExternal(githubNewer.installerUrl!)}
                  className="gap-1.5 text-xs cursor-pointer"
                >
                  <ExternalLink className="size-3.5" />
                  Open GitHub Installer
                </Button>
              )}
            </div>
          )}

        {effectiveError && (
          <div
            className="mt-4 rounded-lg bg-destructive/10 border border-destructive/30 p-3.5 text-xs text-destructive flex flex-wrap items-center justify-between gap-2"
            role="alert"
          >
            <div className="flex items-center gap-2">
              <AlertCircle className="size-4 shrink-0" />
              <span>{effectiveError}</span>
            </div>
            {githubNewer?.installerUrl && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => handleOpenExternal(githubNewer.installerUrl!)}
                className="gap-1.5 text-xs cursor-pointer"
              >
                <ExternalLink className="size-3.5" />
                Download v{githubNewer.version} directly
              </Button>
            )}
          </div>
        )}
      </div>

      {/* Main Content: Release Notes & Settings */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 min-h-0">
        {/* Left: Release Version History */}
        <div className="lg:col-span-4 flex flex-col gap-3">
          <h2 className="text-sm font-semibold text-foreground flex items-center gap-2">
            <History className="size-4 text-brand" />
            Release Versions
          </h2>

          <div className="space-y-2">
            {releases.map((rel) => {
              const isSelected = selectedVersion.version === rel.version;
              return (
                <button
                  key={rel.version}
                  type="button"
                  onClick={() => setSelectedVersionId(rel.version)}
                  className={cn(
                    "w-full rounded-lg border p-3.5 text-left transition-colors cursor-pointer",
                    isSelected
                      ? "border-brand/60 bg-brand/5"
                      : "border-border/60 bg-card hover:bg-accent/40",
                  )}
                >
                  <div className="flex items-center justify-between">
                    <span className="font-bold text-sm text-foreground">v{rel.version}</span>
                    <span className="text-[11px] text-muted-foreground">{rel.releaseDate}</span>
                  </div>
                  <p className="mt-1 text-xs text-muted-foreground line-clamp-1 font-medium">
                    {rel.title}
                  </p>
                  <div className="mt-2 flex items-center gap-2 text-[10px]">
                    {rel.isCurrent && (
                      <span className="rounded bg-brand/20 text-brand px-1.5 py-0.5 font-semibold">
                        Current
                      </span>
                    )}
                    <span className="rounded bg-muted px-1.5 py-0.5 text-muted-foreground capitalize">
                      {rel.channel}
                    </span>
                    <span className="text-muted-foreground">{rel.downloadSize}</span>
                  </div>
                </button>
              );
            })}
          </div>

          {/* Upgrade Preferences */}
          <div className="mt-4 rounded-lg border border-border/60 bg-card p-4 space-y-3.5 text-xs">
            <h3 className="font-semibold text-foreground flex items-center gap-2">
              <Clock className="size-3.5 text-brand" />
              Update Preferences
            </h3>

            <div className="flex items-center justify-between">
              <label htmlFor="update-frequency" className="text-muted-foreground">
                Check Frequency
              </label>
              <select
                id="update-frequency"
                aria-label="Check Frequency"
                value={frequency}
                onChange={(e) => setFrequency(e.target.value)}
                className="rounded border border-input bg-background px-2 py-1 text-xs"
              >
                <option value="6h">Every 6 Hours</option>
                <option value="daily">Daily</option>
                <option value="weekly">Weekly</option>
                <option value="manual">Manual Only</option>
              </select>
            </div>

            <div className="flex items-center justify-between">
              <span className="text-muted-foreground">Automatic Check</span>
              <Switch
                aria-label="Automatic Check"
                checked={autoCheck}
                onCheckedChange={setAutoCheck}
              />
            </div>

            <div className="flex items-center justify-between">
              <span className="text-muted-foreground">Auto-download</span>
              <Switch
                aria-label="Auto-download"
                checked={autoDownload}
                onCheckedChange={setAutoDownload}
              />
            </div>
          </div>
        </div>

        {/* Right: Selected Version Changelog Details */}
        <div className="lg:col-span-8 flex flex-col min-h-0 bg-card rounded-xl border border-border/80 p-5">
          <div className="border-b border-border/60 pb-4 mb-4 flex flex-wrap items-start justify-between gap-2">
            <div>
              <div className="flex items-center gap-2.5">
                <h2 className="text-xl font-bold text-foreground">
                  Moustache v{selectedVersion.version}
                </h2>
                {selectedVersion.isCurrent && (
                  <span className="rounded-full bg-brand/15 text-brand px-2 py-0.5 text-xs font-semibold">
                    Currently Installed
                  </span>
                )}
              </div>
              <p className="text-xs text-muted-foreground mt-0.5">
                Released on {selectedVersion.releaseDate} • {selectedVersion.title}
              </p>
            </div>
            <div className="flex items-center gap-2">
              <span className="rounded-md bg-muted px-2.5 py-1 text-xs font-mono text-muted-foreground">
                Size: {selectedVersion.downloadSize}
              </span>
              {selectedVersion.htmlUrl && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => handleOpenExternal(selectedVersion.htmlUrl!)}
                  className="gap-1 text-xs h-7 cursor-pointer"
                >
                  <ExternalLink className="size-3" />
                  GitHub
                </Button>
              )}
            </div>
          </div>

          <div className="space-y-4 text-xs">
            <div>
              <h3 className="font-semibold text-sm text-foreground mb-2 flex items-center gap-1.5">
                <Sparkles className="size-4 text-brand" />
                Highlights
              </h3>
              <ul className="space-y-1.5 text-foreground/90 pl-1">
                {selectedVersion.highlights.map((h, i) => (
                  <li key={i} className="flex items-start gap-2">
                    <span className="text-brand font-bold">•</span>
                    <span>{h}</span>
                  </li>
                ))}
              </ul>
            </div>

            <div className="pt-2">
              <h3 className="font-semibold text-sm text-foreground mb-2">Detailed Changelog</h3>
              <div className="rounded-lg bg-muted/30 border border-border/40 p-4 font-mono text-[11px] leading-relaxed text-foreground whitespace-pre-wrap max-h-96 overflow-y-auto">
                {selectedVersion.changelog}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
