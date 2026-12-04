import { memo, useMemo } from "react";
import {
  BarChart,
  Bar,
  Cell,
  XAxis,
  YAxis,
  CartesianGrid,
} from "recharts";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "@/components/ui/chart";
import { shortTagName } from "@/lib/networkUtils";
import type { Device } from "@shared/schema";

interface DeviceChartProps {
  devices: Device[];
}

const typeConfig = {
  desktop: { label: "Desktop", color: "hsl(217, 91%, 60%)" },
  mobile: { label: "Mobile", color: "hsl(199, 89%, 48%)" },
  server: { label: "Server", color: "hsl(262, 83%, 58%)" },
  other: { label: "Other", color: "hsl(240, 5%, 65%)" },
} satisfies ChartConfig;

const tagConfig = {
  count: { label: "Devices", color: "hsl(199, 89%, 48%)" },
} satisfies ChartConfig;

const TYPE_ORDER = ["desktop", "mobile", "server", "other"] as const;

export const DeviceChart = memo(function DeviceChart({ devices }: DeviceChartProps) {
  const tagData = useMemo(() => {
    const counts = new Map<string, number>();
    for (const d of devices) {
      const tags = d.tags && d.tags.length > 0 ? d.tags : ["(untagged)"];
      for (const t of tags) {
        const label = t === "(untagged)" ? "Untagged" : shortTagName(t);
        counts.set(label, (counts.get(label) ?? 0) + 1);
      }
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([tag, count]) => ({ tag, count }));
  }, [devices]);

  const typeData = useMemo(() => {
    const counts = new Map<string, number>();
    for (const d of devices) {
      const t = TYPE_ORDER.includes(d.deviceType as (typeof TYPE_ORDER)[number])
        ? d.deviceType
        : "other";
      counts.set(t, (counts.get(t) ?? 0) + 1);
    }
    return TYPE_ORDER.map((t) => ({
      type: typeConfig[t].label,
      count: counts.get(t) ?? 0,
      fill: `var(--color-${t})`,
    }));
  }, [devices]);

  if (devices.length === 0) {
    return (
      <Card>
        <CardContent className="p-6">
          <p className="text-muted-foreground">
            No devices match the current filters.
          </p>
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base">Devices by tag</CardTitle>
        </CardHeader>
        <CardContent>
          <ChartContainer config={tagConfig} className="h-[240px] w-full">
            <BarChart data={tagData} margin={{ left: -20 }}>
              <CartesianGrid vertical={false} />
              <XAxis
                dataKey="tag"
                tickLine={false}
                axisLine={false}
                tickMargin={8}
                fontSize={11}
              />
              <YAxis
                allowDecimals={false}
                tickLine={false}
                axisLine={false}
                fontSize={12}
              />
              <ChartTooltip content={<ChartTooltipContent />} />
              <Bar
                dataKey="count"
                fill="var(--color-count)"
                radius={[4, 4, 0, 0]}
                isAnimationActive={false}
              />
            </BarChart>
          </ChartContainer>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base">Devices by type</CardTitle>
        </CardHeader>
        <CardContent>
          <ChartContainer config={typeConfig} className="h-[240px] w-full">
            <BarChart data={typeData} margin={{ left: -20 }}>
              <CartesianGrid vertical={false} />
              <XAxis
                dataKey="type"
                tickLine={false}
                axisLine={false}
                tickMargin={8}
                fontSize={12}
              />
              <YAxis
                allowDecimals={false}
                tickLine={false}
                axisLine={false}
                fontSize={12}
              />
              <ChartTooltip content={<ChartTooltipContent />} />
              <Bar dataKey="count" radius={[4, 4, 0, 0]} isAnimationActive={false}>
                {typeData.map((entry) => (
                  <Cell key={entry.type} fill={entry.fill} />
                ))}
              </Bar>
            </BarChart>
          </ChartContainer>
        </CardContent>
      </Card>
    </div>
  );
});
