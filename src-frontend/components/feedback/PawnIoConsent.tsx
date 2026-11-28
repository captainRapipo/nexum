import { useCallback, useEffect, useRef, useState } from "react";
import { ExternalLink } from "lucide-react";
import { api, errorMessage, PAWNIO_URL } from "../../lib/api";
import { driverSensorsLive, sensorsUp } from "../../lib/status";
import { useSettings } from "../../hooks/useSettings";
import { useTelemetry } from "../../hooks/useTelemetryStream";
import { SENSOR_DRIVER_FOUND_TEXT, type AgentStatus, type TelemetryPacket } from "../../types";
import { Button, Modal } from "../ui";
import { toast } from "./Toast";

/**
 * [1.2.1] Says once that PawnIO was found (CONTRACT §2.3.2, §5.4). Rust restarts sensor reading by
 * itself when the driver is installed while Nexum runs; "Restart sensor reading" leads to the same toast.
 *
 * The toast is shown when three things hold at the same moment:
 * - a sensor report of this session said PawnIO is missing or too old, and a later one says it is usable;
 * - a reading only that driver delivers has arrived (`driverSensorsLive`), so the text is true and not
 *   only a statement about what is installed;
 * - the Nexum window has the focus (the PawnIO installer usually has it), so the toast is not gone
 *   before anyone could read it.
 * Whatever is missing is waited for, and the current state is looked at again every time: a toast that
 * was waiting is dropped when the driver is reported missing again, and is not shown while sensor
 * reading is down.
 */
function useDriverFoundToast(agent: AgentStatus | null, latest: TelemetryPacket | null) {
  /** A running sensor report of this session said PawnIO is missing or too old. */
  const wasNeeded = useRef(false);
  /** A usable driver was reported after that; the toast has not been shown yet. */
  const pending = useRef(false);
  /** The newest status and packet, for the focus handler. */
  const now = useRef({ agent, latest });
  now.current = { agent, latest };

  const showWhenTrue = useCallback(() => {
    if (!pending.current) return;
    if (!driverSensorsLive(now.current.agent, now.current.latest)) return;
    if (!document.hasFocus()) return;
    pending.current = false;
    toast(SENSOR_DRIVER_FOUND_TEXT, "ok");
  }, []);

  useEffect(() => {
    window.addEventListener("focus", showWhenTrue);
    return () => window.removeEventListener("focus", showWhenTrue);
  }, [showWhenTrue]);

  useEffect(() => {
    // Starting or restarting says nothing about the driver: keep what the last report said.
    if (agent && sensorsUp(agent)) {
      const reasons = agent.limitedReasons ?? [];
      if (reasons.includes("pawnIoMissing") || reasons.includes("pawnIoOutdated")) {
        wasNeeded.current = true;
        pending.current = false;
      } else if (wasNeeded.current && agent.sensorDriver?.ok) {
        wasNeeded.current = false;
        pending.current = true;
      }
    }
    showWhenTrue();
  }, [agent, latest, showWhenTrue]);
}

/**
 * First-run sensor-driver choice (MF-3, CONTRACT §5.4). Shown once while
 * `sensorDriverChoice === "undecided"` and the sensor report says PawnIO is missing or too old.
 * "No kernel driver" is a first-class choice, not an error.
 *
 * [1.2.1] It is driven by the sensor report alone, so it closes by itself when PawnIO is installed
 * while it is open: Rust restarts sensor reading and the new report no longer asks for the driver.
 */
export function PawnIoConsent() {
  const { settings, update, loaded } = useSettings();
  const { agent, latest } = useTelemetry();
  const [saving, setSaving] = useState(false);
  useDriverFoundToast(agent, latest);

  const reasons = agent?.running ? (agent.limitedReasons ?? []) : [];
  const outdated = reasons.includes("pawnIoOutdated");
  const needed = outdated || reasons.includes("pawnIoMissing");
  const open = loaded && settings.sensorDriverChoice === "undecided" && needed;

  const choose = async (choice: "pawnio" | "none") => {
    setSaving(true);
    try {
      if (choice === "pawnio") await api.openExternal(PAWNIO_URL);
    } catch (err) {
      toast(errorMessage(err), "warn");
    }
    try {
      await update({ sensorDriverChoice: choice });
    } catch (err) {
      toast(errorMessage(err), "warn");
    } finally {
      setSaving(false);
    }
  };

  const version = agent?.sensorDriver?.version;
  const minVersion = agent?.sensorDriver?.minVersion ?? "2.1.0";

  return (
    <Modal
      open={open}
      onClose={() => void choose("none")}
      dismissible={!saving}
      closeOnBackdrop={false}
      title={outdated ? "Update the sensor driver?" : "Use a sensor driver?"}
      subtitle="CPU, motherboard and fan sensors need a kernel driver"
      size="md"
      footer={
        <>
          <span className="min-w-0 flex-1" />
          <Button onClick={() => void choose("none")} disabled={saving}>
            Continue without kernel driver
          </Button>
          {/* The dialog's default button: the one primary on screen while it is open. */}
          <Button variant="primary" icon={ExternalLink} onClick={() => void choose("pawnio")} loading={saving}>
            Get PawnIO
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-body text-ink">
        <p>
          PawnIO is a vendor-signed kernel driver. Nexum uses it to read CPU temperature, power and clock, motherboard
          temperatures, voltages and fans, and to control fans.
        </p>
        <ul className="list-disc space-y-1 pl-5 text-ink-2">
          <li>Install it from its official website, pawnio.eu. Nexum never installs or uninstalls it, because other apps may use it.</li>
          <li>
            Nexum needs version {minVersion} or newer.
            {outdated && version ? ` This PC has ${version}.` : ""}
          </li>
          <li>Without it, Nexum still shows GPU, drive, memory and network data, and CPU load.</li>
        </ul>
        <p className="text-callout text-ink-3">You can change this later in Settings, under Sensor driver.</p>
      </div>
    </Modal>
  );
}

export default PawnIoConsent;
