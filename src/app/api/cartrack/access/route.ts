import { NextRequest, NextResponse } from "next/server";
import { cacheGet } from "@/lib/cache";
import { getSupabaseAuthAdminClient, requireAdminAccess } from "@/lib/auth-access";
import { loadCartrackConfig } from "@/lib/cartrack-store";
import {
  deleteVehicleGroup,
  loadCartrackAccessState,
  removeBranchAccount,
  upsertBranchAccount,
  upsertVehicleGroup,
} from "@/lib/cartrack-access-store";
import {
  normalizeStringIdList,
  normalizeVehicleKeyList,
} from "@/lib/cartrack-access-types";
import type { CartrackConfig, LiveCartrackVehicle } from "@/lib/cartrack-types";

interface AccessVehicleSummary {
  vehicleKey: string;
  registration: string;
  displayName: string;
  vehicleTypeId: string;
  vehicleTypeName: string;
  photoUrl: string | null;
}

function buildKnownVehiclesList(
  adminUserId: string,
  config: CartrackConfig
): AccessVehicleSummary[] {
  const typeNames = new Map(config.vehicleTypes.map((t) => [t.id, t.name]));
  const byKey = new Map<string, AccessVehicleSummary>();

  for (const [key, v] of Object.entries(config.vehicles)) {
    const typeName = typeNames.get(v.vehicleTypeId) || v.vehicleTypeId || "Vehicle";
    const displayName = v.customName?.trim()
      ? `${v.customName.trim()} (${v.registration})`
      : v.registration || key;
    byKey.set(key, {
      vehicleKey: key,
      registration: v.registration || key,
      displayName,
      vehicleTypeId: v.vehicleTypeId,
      vehicleTypeName: typeName,
      photoUrl: v.photoUrl || null,
    });
  }

  // Merge any freshly fetched live snapshot vehicles from memory without extra API calls.
  const cachedSnap = cacheGet<{ vehicles?: LiveCartrackVehicle[] }>(
    `cartrack-live:v1:${adminUserId}`
  );
  if (cachedSnap && Array.isArray(cachedSnap.vehicles)) {
    for (const lv of cachedSnap.vehicles) {
      if (!byKey.has(lv.vehicleKey)) {
        byKey.set(lv.vehicleKey, {
          vehicleKey: lv.vehicleKey,
          registration: lv.registration,
          displayName: lv.displayName,
          vehicleTypeId: lv.vehicleTypeId,
          vehicleTypeName: lv.vehicleTypeName,
          photoUrl: lv.photoUrl,
        });
      }
    }
  }

  return [...byKey.values()].sort((a, b) =>
    a.displayName.localeCompare(b.displayName)
  );
}

export async function GET(request: Request) {
  try {
    const auth = await requireAdminAccess(request);
    if (!auth.ok) return auth.response;

    const [state, config] = await Promise.all([
      loadCartrackAccessState(auth.user.id),
      loadCartrackConfig(auth.user.id),
    ]);

    return NextResponse.json({
      groups: state.groups,
      accounts: state.accounts,
      vehicles: buildKnownVehiclesList(auth.user.id, config),
    });
  } catch (error) {
    console.error("Error in GET /api/cartrack/access:", error);
    return NextResponse.json(
      { error: "Failed to load Cartrack access settings" },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const auth = await requireAdminAccess(request);
    if (!auth.ok) return auth.response;
    const adminUserId = auth.user.id;

    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!body) {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    }
    const action = typeof body.action === "string" ? body.action : "";

    if (action === "saveGroup") {
      const id = typeof body.id === "string" ? body.id.trim() : undefined;
      const name = typeof body.name === "string" ? body.name.trim() : "";
      const description =
        typeof body.description === "string" ? body.description.trim() : "";
      const vehicleKeys = normalizeVehicleKeyList(body.vehicleKeys);
      if (!name) {
        return NextResponse.json(
          { error: "Vehicle group name is required" },
          { status: 400 }
        );
      }

      const state = await upsertVehicleGroup(adminUserId, {
        id,
        name,
        description,
        vehicleKeys,
      });
      const config = await loadCartrackConfig(adminUserId);
      return NextResponse.json({
        ok: true,
        groups: state.groups,
        accounts: state.accounts,
        vehicles: buildKnownVehiclesList(adminUserId, config),
      });
    }

    if (action === "deleteGroup") {
      const groupId =
        typeof body.groupId === "string" ? body.groupId.trim() : "";
      if (!groupId) {
        return NextResponse.json(
          { error: "groupId is required" },
          { status: 400 }
        );
      }
      const state = await deleteVehicleGroup(adminUserId, groupId);
      return NextResponse.json({
        ok: true,
        groups: state.groups,
        accounts: state.accounts,
      });
    }

    if (action === "createAccount") {
      const email =
        typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      const password =
        typeof body.password === "string" ? body.password : "";
      const branchName =
        typeof body.branchName === "string" ? body.branchName.trim() : "";
      const groupIds = normalizeStringIdList(body.groupIds);
      const vehicleKeys = normalizeVehicleKeyList(body.vehicleKeys);
      const canMarkServiced = Boolean(body.canMarkServiced);
      const canEditVehicles = Boolean(body.canEditVehicles);

      if (!branchName) {
        return NextResponse.json(
          { error: "Branch or account name is required" },
          { status: 400 }
        );
      }
      if (!email || !email.includes("@")) {
        return NextResponse.json(
          { error: "A valid email address is required" },
          { status: 400 }
        );
      }
      if (password.length < 6) {
        return NextResponse.json(
          { error: "Password must be at least 6 characters" },
          { status: 400 }
        );
      }

      const supabaseAdmin = getSupabaseAuthAdminClient();
      const { data: created, error: createErr } =
        await supabaseAdmin.auth.admin.createUser({
          email,
          password,
          email_confirm: true,
          user_metadata: {
            full_name: branchName,
            branch_name: branchName,
          },
          app_metadata: {
            role: "branch",
            admin_user_id: adminUserId,
          },
        });

      if (createErr || !created.user) {
        return NextResponse.json(
          {
            error:
              createErr?.message || "Failed to create branch login account",
          },
          { status: 400 }
        );
      }

      try {
        const state = await upsertBranchAccount(adminUserId, {
          userId: created.user.id,
          email,
          branchName,
          groupIds,
          vehicleKeys,
          canMarkServiced,
          canEditVehicles,
          isActive: true,
        });
        return NextResponse.json({
          ok: true,
          groups: state.groups,
          accounts: state.accounts,
        });
      } catch (dbErr) {
        // Roll back Auth user creation if access table write failed.
        await supabaseAdmin.auth.admin
          .deleteUser(created.user.id)
          .catch(() => {});
        throw dbErr;
      }
    }

    if (action === "updateAccount") {
      const userId =
        typeof body.userId === "string" ? body.userId.trim() : "";
      if (!userId) {
        return NextResponse.json(
          { error: "userId is required" },
          { status: 400 }
        );
      }

      const current = await loadCartrackAccessState(adminUserId, { force: true });
      const existingAcc = current.accounts.find((a) => a.userId === userId);
      if (!existingAcc) {
        return NextResponse.json(
          { error: "Branch account not found" },
          { status: 404 }
        );
      }

      const branchName =
        typeof body.branchName === "string" && body.branchName.trim()
          ? body.branchName.trim()
          : existingAcc.branchName;
      const groupIds = Array.isArray(body.groupIds)
        ? normalizeStringIdList(body.groupIds)
        : existingAcc.groupIds;
      const vehicleKeys = Array.isArray(body.vehicleKeys)
        ? normalizeVehicleKeyList(body.vehicleKeys)
        : existingAcc.vehicleKeys;
      const canMarkServiced =
        body.canMarkServiced !== undefined
          ? Boolean(body.canMarkServiced)
          : existingAcc.canMarkServiced;
      const canEditVehicles =
        body.canEditVehicles !== undefined
          ? Boolean(body.canEditVehicles)
          : existingAcc.canEditVehicles;
      const isActive =
        body.isActive !== undefined
          ? Boolean(body.isActive)
          : existingAcc.isActive;
      const newPassword =
        typeof body.newPassword === "string" ? body.newPassword : "";

      if (newPassword && newPassword.length < 6) {
        return NextResponse.json(
          { error: "New password must be at least 6 characters" },
          { status: 400 }
        );
      }

      const supabaseAdmin = getSupabaseAuthAdminClient();
      const authUpdates: {
        password?: string;
        user_metadata?: Record<string, string>;
        app_metadata?: Record<string, string>;
      } = {
        user_metadata: {
          full_name: branchName,
          branch_name: branchName,
        },
        app_metadata: {
          role: "branch",
          admin_user_id: adminUserId,
        },
      };
      if (newPassword) authUpdates.password = newPassword;

      const { error: updateErr } =
        await supabaseAdmin.auth.admin.updateUserById(userId, authUpdates);
      if (updateErr) {
        return NextResponse.json(
          { error: `Failed to update login account: ${updateErr.message}` },
          { status: 400 }
        );
      }

      const state = await upsertBranchAccount(adminUserId, {
        userId,
        email: existingAcc.email,
        branchName,
        groupIds,
        vehicleKeys,
        canMarkServiced,
        canEditVehicles,
        isActive,
      });
      return NextResponse.json({
        ok: true,
        groups: state.groups,
        accounts: state.accounts,
      });
    }

    if (action === "deleteAccount") {
      const userId =
        typeof body.userId === "string" ? body.userId.trim() : "";
      if (!userId) {
        return NextResponse.json(
          { error: "userId is required" },
          { status: 400 }
        );
      }

      const current = await loadCartrackAccessState(adminUserId, { force: true });
      const existingAcc = current.accounts.find((a) => a.userId === userId);
      if (!existingAcc) {
        return NextResponse.json(
          { error: "Branch account not found" },
          { status: 404 }
        );
      }

      const supabaseAdmin = getSupabaseAuthAdminClient();
      const { error: deleteAuthErr } =
        await supabaseAdmin.auth.admin.deleteUser(userId);
      if (deleteAuthErr) {
        // Ignore if auth user was already deleted in Supabase Auth
        const msg = deleteAuthErr.message.toLowerCase();
        if (!msg.includes("not found")) {
          return NextResponse.json(
            { error: `Failed to delete Auth account: ${deleteAuthErr.message}` },
            { status: 400 }
          );
        }
      }

      const state = await removeBranchAccount(adminUserId, userId);
      return NextResponse.json({
        ok: true,
        groups: state.groups,
        accounts: state.accounts,
      });
    }

    return NextResponse.json({ error: "Unknown action" }, { status: 400 });
  } catch (error) {
    console.error("Error in POST /api/cartrack/access:", error);
    return NextResponse.json(
      {
        error:
          error instanceof Error
            ? error.message
            : "Cartrack access operation failed",
      },
      { status: 500 }
    );
  }
}
