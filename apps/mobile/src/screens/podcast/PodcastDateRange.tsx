import React, { useEffect, useState } from "react";
import { ActivityIndicator, View } from "react-native";
import { Icon } from "../../components/Icon";
import { PressableSurface } from "../../components/surface/Surface";
import { Text } from "../../components/Typography";
import { toDateKey } from "../../domain/chat/messageState";
import { haptic } from "../../feedback/haptics";
import { t, tf } from "../../i18n";
import { getPodcastRange } from "../../services/api/cardApi";
import { datePlaylist, selectEndpoint, type DateRange } from "../../services/podcast/datePlaylist";
import { dateKeyToDate } from "../../services/time/serverClock";
import { createStyles } from "../../styles";
import { theme } from "../../theme";
import { DatePickerSheet } from "../chat/DatePickerSheet";

const noMarkers = new Set<string>();

function lastWeek(): DateRange {
  const day = new Date();
  const to = toDateKey(day);
  day.setDate(day.getDate() - 6);
  return { from: toDateKey(day), to };
}

export function PodcastDateRange({ busy, onPlay }: {
  busy: boolean;
  onPlay: (playlist: ReturnType<typeof datePlaylist>) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [range, setRange] = useState(lastWeek);
  const [editing, setEditing] = useState<keyof DateRange | null>(null);
  const [month, setMonth] = useState(() => new Date());
  const [result, setResult] = useState<string[] | "error" | null>(null);

  useEffect(() => {
    if (!expanded) return;
    let active = true;
    void getPodcastRange(range.from, range.to).then(
      ({ recordIds }) => { if (active) setResult(recordIds); },
      () => { if (active) setResult("error"); },
    );
    return () => { active = false; };
  }, [expanded, range]);

  function update(next: DateRange) {
    setResult(null);
    setRange(next);
  }

  function changeMonth(offset: number) {
    const next = new Date(month.getFullYear(), month.getMonth() + offset, 1);
    if (next <= new Date()) setMonth(next);
  }

  const playlist = Array.isArray(result) && result.length ? datePlaylist(range, result) : null;
  return <View style={styles.section}>
    <PressableSurface accessibilityRole="button" accessibilityState={{ expanded }}
      fill={theme.colors.fill1} contentStyle={styles.row}
      onPress={() => { setResult(null); setExpanded(!expanded); }}>
      <Icon name="calendar-outline" size={20} color={theme.colors.textSecondary} />
      <Text style={styles.title}>{t("podcast.range_title")}</Text>
      <Icon name={expanded ? "chevron-up" : "chevron-down"} size={18} color={theme.colors.textSecondary} />
    </PressableSurface>
    {expanded && <>
      <View style={styles.dates}>
        {(["from", "to"] as const).map((key) => (
          <PressableSurface key={key} accessibilityRole="button" fill={theme.colors.fill2}
            style={styles.field} contentStyle={styles.date}
            onPress={() => { setMonth(dateKeyToDate(range[key])); setEditing(key); }}>
            <Text style={styles.caption}>{t(key === "from" ? "podcast.range_from" : "podcast.range_to")}</Text>
            <Text style={styles.value}>{range[key]}</Text>
          </PressableSurface>
        ))}
      </View>
      {result === null ? <ActivityIndicator style={styles.loading} color={theme.colors.textMuted} />
        : result === "error" ? <View style={styles.row}>
          <Text style={styles.error}>{t("podcast.range_error")}</Text>
          <PressableSurface accessibilityRole="button" fill={theme.colors.fill2} contentStyle={styles.action}
            onPress={() => update({ ...range })}><Text style={styles.value}>{t("common.retry")}</Text></PressableSurface>
        </View> : playlist ? <>
          <Text accessibilityLiveRegion="polite" style={styles.caption}>{tf("podcast.cards_count", { count: result.length })}</Text>
          <PressableSurface accessibilityRole="button" disabled={busy} feedback={null} fill={theme.colors.accent}
            contentStyle={styles.action} onPress={() => onPlay(playlist)}>
            {busy ? <ActivityIndicator color={theme.colors.onAccent} /> : <>
              <Icon name="play" size={18} color={theme.colors.onAccent} />
              <Text style={styles.play}>{t("podcast.range_play")}</Text>
            </>}
          </PressableSurface>
        </> : <Text style={styles.caption}>{t("podcast.range_empty")}</Text>}
    </>}
    {editing && <DatePickerSheet visible allowEmptyDates hasRecordDateKeys={noMarkers}
      maximumDate={new Date()} selectedDate={dateKeyToDate(range[editing])} monthCursor={month}
      onClose={() => setEditing(null)} onPrevMonth={() => changeMonth(-1)} onNextMonth={() => changeMonth(1)}
      onSelectDate={(day) => {
        haptic.select();
        update(selectEndpoint(range, editing, toDateKey(day)));
        setEditing(null);
      }} />}
  </View>;
}

const styles = createStyles(() => ({
  section: { marginTop: 12, gap: 10 },
  row: { minHeight: 46, flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 12 },
  title: { flex: 1, fontSize: 15, fontWeight: "600", color: theme.colors.text },
  dates: { flexDirection: "row", gap: 10 },
  field: { flex: 1 },
  date: { gap: 4, padding: 12 },
  caption: { color: theme.colors.textSecondary, fontSize: 13 },
  value: { color: theme.colors.text, fontSize: 15, fontWeight: "600" },
  loading: { height: 46 },
  error: { flex: 1, color: theme.colors.textSecondary, fontSize: 14 },
  action: { minHeight: 46, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, paddingHorizontal: 14 },
  play: { color: theme.colors.onAccent, fontSize: 16, fontWeight: "600" },
}));
