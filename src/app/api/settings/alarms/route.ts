import { NextRequest, NextResponse } from "next/server";
import { getSupabaseServiceRole } from "@/lib/supabase";
import {
  getAlarmPreset,
  isValidAlarmTime,
  isValidPresetId,
  normalizeAlarmDays,
} from "@/lib/alarm-presets";
import {
  createScheduledAlarm,
  deleteScheduledAlarm,
  listScheduledAlarms,
  updateScheduledAlarm,
} from "@/lib/alarm-store";

async function getUser(request: Request) {
  const cookieHeader = request.headers.get("cookie") || "";
  const cookies = Object.fromEntries(
    cookieHeader.split(";").map((c) => {
      const [key, ...val] = c.trim().split("=");
      return [key, val.join("=")];
    })
  );

  const accessToken = cookies["sb-access-token"];
  if (!accessToken) return null;

  const supabase = getSupabaseServiceRole();
  const { data } = await supabase.auth.getUser(accessToken);
  return data.user;
}

export async function GET(request: Request) {
  try {
    const user = await getUser(request);
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const alarms = await listScheduledAlarms(user.id);
    return NextResponse.json({ alarms });
  } catch (error) {
    console.error("Error fetching scheduled alarms:", error);
    return NextResponse.json(
      { error: "Failed to fetch scheduled alarms" },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const user = await getUser(request);
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    if (!body) {
      return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
    }

    const label = typeof body.label === "string" ? body.label.trim() : "";
    const time = typeof body.time === "string" ? body.time.trim() : "";
    const soundId = isValidPresetId(body.soundId) ? body.soundId : "rooster";
    const preset = getAlarmPreset(soundId);
    const messageRaw =
      typeof body.message === "string" ? body.message.trim() : "";
    const message = messageRaw || preset.defaultMessage;
    const days = normalizeAlarmDays(body.days);
    const enabled = body.enabled !== false;

    if (!label) {
      return NextResponse.json(
        { error: "Alarm label is required" },
        { status: 400 }
      );
    }
    if (!isValidAlarmTime(time)) {
      return NextResponse.json(
        { error: "Alarm time must be valid HH:mm format" },
        { status: 400 }
      );
    }

    const result = await createScheduledAlarm(user.id, {
      label: label.slice(0, 80),
      time,
      days,
      soundId,
      message: message.slice(0, 240),
      enabled,
    });

    return NextResponse.json(result, { status: 201 });
  } catch (error) {
    console.error("Error creating scheduled alarm:", error);
    return NextResponse.json(
      {
        error:
          error instanceof Error ? error.message : "Failed to create alarm",
      },
      { status: 500 }
    );
  }
}

export async function PATCH(request: NextRequest) {
  try {
    const user = await getUser(request);
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const body = (await request.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;
    const id = typeof body?.id === "string" ? body.id.trim() : "";
    if (!id) {
      return NextResponse.json({ error: "Alarm id is required" }, { status: 400 });
    }

    const patch: Parameters<typeof updateScheduledAlarm>[1] = { id };

    if (body?.label !== undefined) {
      const label = typeof body.label === "string" ? body.label.trim() : "";
      if (!label) {
        return NextResponse.json(
          { error: "Alarm label is required" },
          { status: 400 }
        );
      }
      patch.label = label.slice(0, 80);
    }

    if (body?.time !== undefined) {
      const time = typeof body.time === "string" ? body.time.trim() : "";
      if (!isValidAlarmTime(time)) {
        return NextResponse.json(
          { error: "Alarm time must be valid HH:mm format" },
          { status: 400 }
        );
      }
      patch.time = time;
    }

    if (body?.days !== undefined) {
      patch.days = normalizeAlarmDays(body.days);
    }

    if (body?.soundId !== undefined) {
      if (!isValidPresetId(body.soundId)) {
        return NextResponse.json(
          { error: "Invalid preset alarm sound" },
          { status: 400 }
        );
      }
      patch.soundId = body.soundId;
    }

    if (body?.message !== undefined) {
      const raw = typeof body.message === "string" ? body.message.trim() : "";
      const fallbackSound =
        patch.soundId ?? "rooster";
      patch.message =
        raw.slice(0, 240) || getAlarmPreset(fallbackSound).defaultMessage;
    }

    if (body?.enabled !== undefined) {
      patch.enabled = Boolean(body.enabled);
    }

    const updated = await updateScheduledAlarm(user.id, patch);
    if (!updated) {
      return NextResponse.json({ error: "Alarm not found" }, { status: 404 });
    }

    return NextResponse.json(updated);
  } catch (error) {
    console.error("Error updating scheduled alarm:", error);
    return NextResponse.json(
      {
        error:
          error instanceof Error ? error.message : "Failed to update alarm",
      },
      { status: 500 }
    );
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const user = await getUser(request);
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const queryId = request.nextUrl.searchParams.get("id")?.trim() || "";
    const body = !queryId
      ? ((await request.json().catch(() => null)) as Record<
          string,
          unknown
        > | null)
      : null;
    const id =
      queryId || (typeof body?.id === "string" ? body.id.trim() : "");

    if (!id) {
      return NextResponse.json({ error: "Alarm id is required" }, { status: 400 });
    }

    const alarms = await deleteScheduledAlarm(user.id, id);
    return NextResponse.json({ alarms });
  } catch (error) {
    console.error("Error deleting scheduled alarm:", error);
    return NextResponse.json(
      {
        error:
          error instanceof Error ? error.message : "Failed to delete alarm",
      },
      { status: 500 }
    );
  }
}
