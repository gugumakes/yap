import { token, Text, type JSX } from 'nsh';
import { FinePrint } from '../primitives';
import { Button as Pressable, Tooltip } from 'nsh/base';

export const axisFont =
  '12px "Courier Prime", STFangsong, FangSong, FangSong_GB2312, "Noto Serif SC", "Songti SC", STSong, serif';

export function ChartTooltip(props: { title: string; children: JSX.Element }) {
  return (
    <Tooltip class="min-w-[180px] max-w-[320px] rounded-[3px] border border-strong border-t-2 border-t-ink bg-slip px-[9px] py-[6px] gap-[4px] shadow-md">
      <Text class="text-[13px] font-bold text-ink tabular-nums border-b border-dashed border-line pb-[4px]">
        {props.title}
      </Text>
      {props.children}
    </Tooltip>
  );
}

export function Stamp(props: {
  children: JSX.Element;
  muted?: boolean;
  tracked?: boolean;
  testID?: string;
}) {
  return (
    <Text
      testID={props.testID}
      class="text-[12px] font-bold uppercase shrink leading-[17px]"
      style={{
        letterSpacing: props.tracked ? 0.72 : 0,
        color: token(props.muted ? 'muted' : 'ink'),
      }}
    >
      {props.children}
    </Text>
  );
}

export function Link(props: { label: string; onPress: () => void; testID?: string }) {
  return (
    <Pressable
      testID={props.testID}
      class="rounded-[1px] hover:bg-subtle focus-visible:ring-1 focus-visible:ring-accent"
      onPress={props.onPress}
    >
      <FinePrint class="font-bold uppercase leading-[17px]">{props.label}</FinePrint>
    </Pressable>
  );
}
