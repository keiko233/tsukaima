"use client";

export {
	Alert,
	CodeBlock,
	EmptyState,
	Field,
	KeyValueList,
	PluginPage,
	PluginSection,
	PluginToolbar,
	ProgressBar,
	RelativeTime,
	Skeleton,
	Stat,
	StatGrid,
	StatusBadge,
	StatusDot,
} from "./components.tsx";
export type { FieldProps } from "./components.tsx";
export { FieldSelect } from "./field-select.tsx";
export type { FieldSelectOption } from "./field-select.tsx";
export { PluginConfigForm } from "./config-form.tsx";
export type { PluginConfigFormProps, PluginConfigGroup } from "./config-form.tsx";
export {
	CompactModelRow,
	MODEL_CAPABILITY_CHIPS,
	ModelGroupSection,
	ModelListToolbar,
	capabilityChips,
	filterModels,
	formatContextWindow,
	groupModels,
	modelListFilters,
	useModelListState,
} from "./model-list.tsx";
export type {
	CompactModelRowProps,
	CompactModelSummary,
	ModelGroup,
	ModelGroupBy,
	ModelGroupSectionProps,
	ModelListFilter,
	ModelListFilterId,
	ModelListToolbarProps,
} from "./model-list.tsx";
export {
	PluginPanelProvider,
	usePluginConfig,
	usePluginI18n,
	usePluginPanel,
	usePluginNavigation,
	usePluginRpc,
	usePluginToast,
} from "./context.tsx";
export type {
	PluginConfigApi,
	PluginNavigationApi,
	PluginNotifyApi,
	PluginPanelContextValue,
	PluginRpcApi,
	PluginSummary,
} from "./context.tsx";
export {
	HOST_UI_VERSION,
	UiComponentRenderer,
	declarativeUiRegistry,
	isUiVersionCompatible,
	resolvePluginUiComponent,
	resolveUiComponent,
	uiComponentRegistry,
} from "./registry.tsx";
export type {
	DeclarativeUiComponentName,
	DeclarativeUiRegistryEntry,
	DeclarativeUiRenderProps,
	PluginUiComponentName,
	UiComponentResolution,
} from "./registry.tsx";
export { definePluginOverlay, definePluginUi, resolvePluginUi } from "./define.ts";
export type {
	PluginOverlayDefinition,
	PluginOverlayLoader,
	PluginOverlayModule,
	PluginPanelDefinition,
	PluginPanelIcon,
	PluginSidebarDefinition,
	PluginUiLayout,
	PluginUiModuleDefinition,
	PluginUiSurface,
	PluginUiLoader,
	PluginUiModule,
	ResolvedPluginUi,
} from "./define.ts";
export { Button, ButtonLink, IconButton } from "@tsukaima/ui/components/motion/button";
export type {
	ButtonProps,
	ButtonSize,
	ButtonVariant,
	IconButtonProps,
} from "@tsukaima/ui/components/motion/button";
export {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@tsukaima/ui/components/motion/card";
export { Checkbox } from "@tsukaima/ui/components/motion/checkbox";
export { Input } from "@tsukaima/ui/components/motion/input";
export { Switch } from "@tsukaima/ui/components/motion/switch";
export { Tabs, TabsContent, TabsList, TabsTrigger } from "@tsukaima/ui/components/motion/tabs";
export { cn } from "@tsukaima/ui/lib/utils";
export {
	Chip,
	Kbd,
	NumberInput,
	RadioGroup,
	Spinner,
	STATUS_KEYS,
	StatusIcon,
	Tag,
	TextLink,
	Textarea,
} from "@tsukaima/ui";
export type {
	ChipMessages,
	ChipProps,
	ControlSize,
	KbdProps,
	NumberInputProps,
	RadioGroupOption,
	RadioGroupProps,
	SpinnerProps,
	StatusBadgeProps,
	StatusIconProps,
	StatusKey,
	StatusMessages,
	TagProps,
	TextLinkProps,
	TextareaProps,
} from "@tsukaima/ui";
export type { PluginI18n, PluginI18nSource } from "../i18n/index.ts";
export { statusText } from "../i18n/index.ts";
export {
	Disclosure,
	DisclosurePanel,
	DisclosureTrigger,
	EditorialDialog,
	EditorialDialogBackdrop,
	EditorialDialogClose,
	EditorialDialogContent,
	EditorialDialogDescription,
	EditorialDialogTitle,
	EditorialDialogTrigger,
	ExpandableRow,
	EditorialGroup,
	KpiStrip,
	EditorialPageHeader,
	EditorialPopover,
	EditorialPopoverClose,
	EditorialPopoverContent,
	EditorialPopoverDescription,
	EditorialPopoverTitle,
	EditorialPopoverTrigger,
	PreferenceRow,
	SegmentedControl,
	EditorialSelect,
	EditorialSelectContent,
	EditorialSelectItem,
	EditorialSelectTrigger,
	EditorialSelectValue,
	EditorialSwitch,
	EditorialTabs,
	EditorialTabsContent,
	EditorialTabsList,
	EditorialTabsTrigger,
} from "@tsukaima/ui";
export type {
	DisclosureProps,
	ExpandableRowProps,
	EditorialGroupProps,
	KpiItem,
	KpiStripProps,
	EditorialPageHeaderProps,
	PreferenceRowProps,
	SegmentedControlProps,
	EditorialSelectProps,
	EditorialSwitchProps,
	EditorialTabsProps,
} from "@tsukaima/ui";
