import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { mockBackend } from "../testBackend";
import { UpgradeManagerPage } from "./UpgradeManagerPage";

function setupBackend(status = "idle", availableVersion: string | null = null) {
  return mockBackend({
    app_info: () => ({
      name: "Moustache",
      version: "1.2.0",
      os: "windows",
      arch: "x86_64",
      userName: "Alex",
    }),
    get_update_status: () => ({
      currentVersion: "1.2.0",
      configured: true,
      status,
      availableVersion,
      releaseNotes: availableVersion ? "Bug fixes and improvements" : null,
      releaseDate: null,
      downloadedBytes: 0,
      totalBytes: null,
      upToDate: false,
      error: null,
    }),
    check_for_updates: () => ({
      currentVersion: "1.2.0",
      configured: true,
      status: "checking",
      availableVersion: null,
      releaseNotes: null,
      releaseDate: null,
      downloadedBytes: 0,
      totalBytes: null,
      upToDate: false,
      error: null,
    }),
    fetch_github_releases: () => [],
  });
}

describe("UpgradeManagerPage", () => {
  it("renders the upgrade manager and version details", async () => {
    setupBackend();
    render(<UpgradeManagerPage />);
    expect(screen.getByRole("heading", { name: /Upgrade Manager/i })).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: /Check for Updates/i })).toBeInTheDocument();
    expect(screen.getByText(/Release Versions/i)).toBeInTheDocument();
  });

  it("checks for updates when clicking the check button", async () => {
    const { argsOf } = setupBackend();
    render(<UpgradeManagerPage />);
    const checkBtn = await screen.findByRole("button", { name: /Check for Updates/i });
    fireEvent.click(checkBtn);
    await waitFor(() => expect(argsOf("check_for_updates")).toHaveLength(1));
    expect(await screen.findByText(/Checking for updates/i)).toBeInTheDocument();
  });

  it("allows selecting a release channel", () => {
    setupBackend();
    render(<UpgradeManagerPage />);
    const channelSelect = screen.getByLabelText(/Release Channel:/i);
    expect(channelSelect).toBeInTheDocument();
    fireEvent.change(channelSelect, { target: { value: "beta" } });
    expect((channelSelect as HTMLSelectElement).value).toBe("beta");
  });
});
