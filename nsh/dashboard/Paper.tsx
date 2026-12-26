import { Text, View, type JSX } from 'nsh';
import { Button as Pressable } from 'nsh/base';
import { colors } from '../ui';

export function Stamp(props: {
  children: JSX.Element;
  muted?: boolean;
  tracked?: boolean;
  testID?: string;
}) {
  return (
    <Text
      testID={props.testID}
      class="text-[12px] font-bold uppercase shrink"
      style={{
        letterSpacing: props.tracked ? 0.72 : 0,
        lineHeight: 17,
        color: props.muted ? colors().muted : colors().ink,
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
      <Text class="font-bold uppercase text-[12px] text-muted" style={{ lineHeight: 17 }}>
        {props.label}
      </Text>
    </Pressable>
  );
}

export function Tabs<T extends string | number>(props: {
  id: string;
  label: string;
  options: readonly (readonly [T, string])[];
  current: T;
  change: (value: T) => void;
  dense?: boolean;
}) {
  return (
    <View
      role="group"
      accessibilityLabel={props.label}
      class="flex-row rounded-[1.5px] overflow-hidden border border-line"
      style={{ backgroundColor: colors().slip }}
    >
      <Each of={props.options} key={(option) => option[0]}>
        {(option, index) => {
          const active = () => props.current === option()[0];
          return (
            <Pressable
              testID={props.id + '-' + option()[0]}
              accessibilityState={{ pressed: active() }}
              onPress={() => props.change(option()[0])}
              class="justify-center focus-visible:outline-2 focus-visible:outline-accent"
              classList={{
                'border-l border-line': index() > 0,
                'bg-ink': active(),
                'hover:bg-subtle': !active(),
              }}
              style={{
                height: props.dense ? 20 : 22,
                paddingHorizontal: props.dense ? 4.69 : 7.81,
              }}
            >
              <Text
                class={active() ? 'font-bold' : ''}
                style={{
                  fontSize: props.dense ? 12 : 13,
                  color: active() ? colors().slip : colors().secondary,
                }}
              >
                {option()[1]}
              </Text>
            </Pressable>
          );
        }}
      </Each>
    </View>
  );
}
