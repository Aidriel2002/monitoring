"use client";

import { useEffect, useState } from "react";
import Modal from "@/components/Modal";
import type {
  CartrackMaintenanceRule,
  CartrackVehicleCustomization,
  CartrackVehicleTypeConfig,
} from "@/lib/cartrack-types";

const INPUT_CLASS =
  "mt-1 block w-full px-3 py-2 border border-gray-300 rounded-md shadow-sm focus:outline-none focus:ring-blue-500 focus:border-blue-500 text-sm bg-white";

/** Resize uploaded vehicle photo to a small JPEG avatar so Supabase config stays tiny. */
async function compressVehiclePhoto(file: File): Promise<string> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("Failed to read image file"));
    reader.readAsDataURL(file);
  });

  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error("Unsupported image format"));
    el.src = dataUrl;
  });

  const maxSize = 160;
  const scale = Math.min(1, maxSize / Math.max(img.width || 1, img.height || 1));
  const w = Math.max(1, Math.round((img.width || maxSize) * scale));
  const h = Math.max(1, Math.round((img.height || maxSize) * scale));

  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas unavailable");
  ctx.drawImage(img, 0, 0, w, h);
  return canvas.toDataURL("image/jpeg", 0.8);
}

export interface VehicleEditSavePayload {
  vehicleKey: string;
  vehicleId?: string | null;
  registration: string;
  customName: string;
  vehicleTypeId: string;
  customAlertKm: number | null;
  photoUrl: string | null;
  lastServiceKmByRule: Record<string, number>;
}

export default function CartrackVehicleEditModal({
  open,
  vehicle,
  apiOdometerKm,
  vehicleTypes,
  maintenanceRules,
  onClose,
  onSave,
  onError,
}: {
  open: boolean;
  vehicle: CartrackVehicleCustomization | null;
  apiOdometerKm: number | null;
  vehicleTypes: CartrackVehicleTypeConfig[];
  maintenanceRules: CartrackMaintenanceRule[];
  onClose: () => void;
  onSave: (payload: VehicleEditSavePayload) => Promise<boolean>;
  onError?: (message: string) => void;
}) {
  const [customName, setCustomName] = useState("");
  const [vehicleTypeId, setVehicleTypeId] = useState("");
  const [customAlertKm, setCustomAlertKm] = useState("");
  const [photoUrl, setPhotoUrl] = useState<string | null>(null);
  const [uploadingPhoto, setUploadingPhoto] = useState(false);
  const [alreadyOilAtKm, setAlreadyOilAtKm] = useState("");
  const [lastServiceMap, setLastServiceMap] = useState<Record<string, number>>(
    {}
  );
  const [saving, setSaving] = useState(false);

  const oilRule =
    maintenanceRules.find(
      (r) => r.id === "change-oil" || r.useVehicleTypeThreshold
    ) || maintenanceRules[0];

  useEffect(() => {
    if (!open || !vehicle) return;
    const primaryRule =
      maintenanceRules.find(
        (r) => r.id === "change-oil" || r.useVehicleTypeThreshold
      ) || maintenanceRules[0];
    const lastOil =
      primaryRule && vehicle.lastServiceKmByRule?.[primaryRule.id] != null
        ? String(vehicle.lastServiceKmByRule[primaryRule.id])
        : "";
    setCustomName(vehicle.customName || "");
    setVehicleTypeId(vehicle.vehicleTypeId || vehicleTypes[0]?.id || "sedan");
    setCustomAlertKm(
      vehicle.customAlertKm != null ? String(vehicle.customAlertKm) : ""
    );
    setPhotoUrl(vehicle.photoUrl || null);
    setAlreadyOilAtKm(lastOil);
    setLastServiceMap({ ...(vehicle.lastServiceKmByRule || {}) });
  }, [open, vehicle, vehicleTypes, maintenanceRules]);

  async function handlePhotoSelected(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      onError?.("Please choose an image file (PNG, JPG, WebP).");
      return;
    }
    setUploadingPhoto(true);
    try {
      const compressed = await compressVehiclePhoto(file);
      setPhotoUrl(compressed);
    } catch (err) {
      onError?.(
        err instanceof Error ? err.message : "Failed to process vehicle photo"
      );
    } finally {
      setUploadingPhoto(false);
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!vehicle) return;

    const customAlertParsed =
      customAlertKm.trim() !== "" && Number.isFinite(Number(customAlertKm))
        ? Math.max(1, Number(customAlertKm))
        : null;

    const nextLastMap = { ...lastServiceMap };
    if (oilRule && alreadyOilAtKm.trim() !== "") {
      const parsedOilAt = Number(alreadyOilAtKm);
      if (Number.isFinite(parsedOilAt) && parsedOilAt >= 0) {
        nextLastMap[oilRule.id] = Math.round(parsedOilAt * 10) / 10;
      }
    }

    setSaving(true);
    try {
      const ok = await onSave({
        vehicleKey: vehicle.vehicleKey,
        vehicleId: vehicle.vehicleId,
        registration: vehicle.registration,
        customName: customName.trim(),
        vehicleTypeId: vehicleTypeId || vehicle.vehicleTypeId,
        customAlertKm: customAlertParsed,
        photoUrl,
        lastServiceKmByRule: nextLastMap,
      });
      if (ok) onClose();
    } finally {
      setSaving(false);
    }
  }

  const apiOdo = apiOdometerKm ?? 0;
  const selectedType =
    vehicleTypes.find((t) => t.id === vehicleTypeId) || vehicleTypes[0];
  const alertStep =
    customAlertKm.trim() !== "" && Number.isFinite(Number(customAlertKm))
      ? Math.max(1, Number(customAlertKm))
      : selectedType?.alertKm ?? 4990;
  const dueStep = Math.max(selectedType?.dueKm ?? 5000, alertStep);
  const parsedOilAt =
    alreadyOilAtKm.trim() !== "" && Number.isFinite(Number(alreadyOilAtKm))
      ? Math.max(0, Number(alreadyOilAtKm))
      : 0;
  const usedKm =
    apiOdo >= parsedOilAt ? Math.round((apiOdo - parsedOilAt) * 10) / 10 : 0;
  const nextAlertOdo = Math.round((parsedOilAt + alertStep) * 10) / 10;
  const nextDueOdo = Math.round((parsedOilAt + dueStep) * 10) / 10;

  return (
    <Modal
      open={open && Boolean(vehicle)}
      title={`Edit Vehicle — ${vehicle?.customName || vehicle?.registration || ""}`}
      onClose={onClose}
    >
      {vehicle && (
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 bg-gray-50 border border-gray-200 rounded-lg p-3 text-xs">
            <div>
              <span className="text-gray-500">Registration / Plate:</span>{" "}
              <strong className="font-mono text-gray-900">
                {vehicle.registration}
              </strong>
            </div>
            <div>
              <span className="text-gray-500">Cartrack API Odometer:</span>{" "}
              <strong className="font-mono text-gray-900">
                {apiOdometerKm != null
                  ? `${apiOdometerKm.toLocaleString()} km`
                  : "Waiting for live API"}
              </strong>
            </div>
          </div>

          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1.5">
              Vehicle Photo (shown on Cartrack Map)
            </label>
            <div className="flex flex-wrap items-center gap-3 p-3 border border-gray-200 rounded-lg bg-gray-50/70">
              {photoUrl ? (
                <img
                  src={photoUrl}
                  alt={customName || vehicle.registration}
                  className="w-14 h-14 rounded-full object-cover border-2 border-gray-300 shrink-0"
                />
              ) : (
                <div className="w-14 h-14 rounded-full bg-white border border-dashed border-gray-300 flex items-center justify-center text-xs text-gray-400 shrink-0">
                  No photo
                </div>
              )}
              <div className="flex-1 min-w-[180px] space-y-1.5">
                <div className="flex flex-wrap items-center gap-2">
                  <label className="cursor-pointer px-3 py-1.5 text-xs font-medium text-blue-700 bg-white border border-blue-500 rounded hover:bg-blue-50">
                    {uploadingPhoto
                      ? "Processing..."
                      : photoUrl
                        ? "Change Photo"
                        : "Upload Photo"}
                    <input
                      type="file"
                      accept="image/*"
                      onChange={(e) => void handlePhotoSelected(e)}
                      className="hidden"
                    />
                  </label>
                  {photoUrl && (
                    <button
                      type="button"
                      onClick={() => setPhotoUrl(null)}
                      className="px-2.5 py-1.5 text-xs font-medium text-red-600 bg-white border border-red-300 rounded hover:bg-red-50"
                    >
                      Remove Photo
                    </button>
                  )}
                </div>
                <p className="text-[11px] text-gray-500">
                  Border color on map: Green (moving), Blue (parked), Orange (nearly overdue), Red (overdue).
                </p>
              </div>
            </div>
          </div>

          <div>
            <label className="block text-sm font-medium text-gray-700">
              Custom Vehicle Name
            </label>
            <input
              type="text"
              value={customName}
              onChange={(e) => setCustomName(e.target.value)}
              placeholder={vehicle.registration}
              className={INPUT_CLASS}
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-sm font-medium text-gray-700">
                Vehicle Type
              </label>
              <select
                value={vehicleTypeId}
                onChange={(e) => setVehicleTypeId(e.target.value)}
                className={INPUT_CLASS}
              >
                {vehicleTypes.map((vt) => (
                  <option key={vt.id} value={vt.id}>
                    {vt.name} ({vt.alertKm.toLocaleString()} km)
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700">
                Alert Override (km, optional)
              </label>
              <input
                type="number"
                min={1}
                value={customAlertKm}
                onChange={(e) => setCustomAlertKm(e.target.value)}
                placeholder="Use vehicle type default"
                className={INPUT_CLASS}
              />
            </div>
          </div>

          <div className="border border-emerald-200 bg-emerald-50/50 rounded-lg p-3.5 space-y-2.5">
            <div>
              <h4 className="text-sm font-semibold text-emerald-900">
                Already Changed Oil? (Forgot to Update System)
              </h4>
              <p className="text-xs text-emerald-700 mt-0.5">
                Enter the odometer when the car last changed oil. The km
                already driven since then ({usedKm.toLocaleString()} km)
                counts toward the next oil change cycle.
              </p>
            </div>

            <div>
              <label className="block text-xs font-medium text-gray-700">
                Already change oil at (Odometer km)
              </label>
              <div className="mt-1 flex gap-2">
                <input
                  type="number"
                  min={0}
                  step="0.1"
                  value={alreadyOilAtKm}
                  onChange={(e) => {
                    setAlreadyOilAtKm(e.target.value);
                    if (oilRule) {
                      const val =
                        e.target.value.trim() === ""
                          ? 0
                          : Math.max(0, Number(e.target.value) || 0);
                      setLastServiceMap((prev) => ({
                        ...prev,
                        [oilRule.id]: val,
                      }));
                    }
                  }}
                  placeholder="e.g. 4990 or 15000"
                  className="flex-1 px-3 py-2 border border-gray-300 rounded-md shadow-sm text-sm bg-white font-mono"
                />
                <button
                  type="button"
                  onClick={() => {
                    const rounded = Math.round(apiOdo * 10) / 10;
                    setAlreadyOilAtKm(String(rounded));
                    if (oilRule) {
                      setLastServiceMap((prev) => ({
                        ...prev,
                        [oilRule.id]: rounded,
                      }));
                    }
                  }}
                  className="px-3 py-2 text-xs font-medium text-emerald-700 bg-white border border-emerald-500 rounded-md hover:bg-emerald-50 shrink-0"
                >
                  Use API Odo ({apiOdo.toLocaleString()} km)
                </button>
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 pt-1 text-xs">
              <div className="bg-white border border-emerald-200 rounded px-2.5 py-1.5">
                <div className="text-gray-500">Used km so far</div>
                <div className="font-mono font-bold text-gray-900">
                  {usedKm.toLocaleString()} km
                </div>
              </div>
              <div className="bg-white border border-emerald-200 rounded px-2.5 py-1.5">
                <div className="text-gray-500">Next Alert at</div>
                <div className="font-mono font-bold text-amber-700">
                  {nextAlertOdo.toLocaleString()} km
                </div>
              </div>
              <div className="bg-white border border-emerald-200 rounded px-2.5 py-1.5">
                <div className="text-gray-500">New Change Oil Due</div>
                <div className="font-mono font-bold text-emerald-700">
                  {nextDueOdo.toLocaleString()} km
                </div>
              </div>
            </div>
          </div>

          {maintenanceRules.filter((r) => r.id !== oilRule?.id).length > 0 && (
            <div className="border-t border-gray-200 pt-3 space-y-2">
              <p className="text-xs font-semibold text-gray-700">
                Other Maintenance Last-Done Odometer (km)
              </p>
              {maintenanceRules
                .filter((r) => r.id !== oilRule?.id)
                .map((r) => {
                  const lastDone = lastServiceMap[r.id] ?? 0;
                  return (
                    <div
                      key={r.id}
                      className="flex flex-wrap items-center justify-between gap-2 border border-gray-200 rounded p-2 text-xs"
                    >
                      <span className="font-medium text-gray-800">{r.name}</span>
                      <div className="flex items-center gap-2">
                        <input
                          type="number"
                          min={0}
                          step="0.1"
                          value={lastDone}
                          onChange={(e) =>
                            setLastServiceMap((prev) => ({
                              ...prev,
                              [r.id]: Math.max(0, Number(e.target.value) || 0),
                            }))
                          }
                          className="w-28 px-2 py-1 border border-gray-300 rounded font-mono"
                          title="Odometer reading when this maintenance was last completed"
                        />
                        <button
                          type="button"
                          onClick={() =>
                            setLastServiceMap((prev) => ({
                              ...prev,
                              [r.id]: Math.round(apiOdo * 10) / 10,
                            }))
                          }
                          className="px-2 py-1 text-emerald-700 border border-emerald-500 rounded hover:bg-emerald-50"
                        >
                          Set to API ({apiOdo.toLocaleString()} km)
                        </button>
                      </div>
                    </div>
                  );
                })}
            </div>
          )}

          <div className="flex justify-end gap-2 pt-3 border-t border-gray-200">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-sm font-medium text-gray-600 bg-white border border-gray-400 rounded-md hover:bg-gray-100"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="px-4 py-2 text-sm font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700 disabled:opacity-50"
            >
              {saving ? "Saving..." : "Save Vehicle"}
            </button>
          </div>
        </form>
      )}
    </Modal>
  );
}
