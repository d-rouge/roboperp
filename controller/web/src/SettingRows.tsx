import type { BotSettings, StrategyDefinition } from './bot.types'
import InlineSettingEditor from './InlineSettingEditor'
import type { Setting } from './setting-groups'
import type { SettingId } from './settings-fields'

interface SettingRowsProps {
  botName: string;
  settings: BotSettings;
  availableStrategies: StrategyDefinition[];
  items: Setting[];
  editing: SettingId | null;
  disabled: boolean;
  fieldDisabled?: (setting: Setting) => boolean;
  fieldTitle?: (setting: Setting) => string;
  onEdit: (id: SettingId) => void;
  onClose: () => void;
  onSaved: () => void;
}

export default function SettingRows({
  botName, settings, availableStrategies, items, editing, disabled,
  fieldDisabled, fieldTitle, onEdit, onClose, onSaved,
}: SettingRowsProps) {
  return (
    <dl>
      {items.map((setting) => (
        <div className={`setting-row${editing === setting.id ? ' setting-row--editing' : ''}`} key={setting.id}>
          <dt><span>{setting.label}</span><small>{setting.description}</small></dt>
          <dd>
            {editing === setting.id ? (
              <InlineSettingEditor
                key={`${botName}-${setting.id}`}
                botName={botName}
                field={setting.id}
                label={setting.label}
                settings={settings}
                availableStrategies={availableStrategies}
                onClose={onClose}
                onSaved={onSaved}
              />
            ) : (
              <button className="setting-value-button" type="button"
                aria-label={`Edit ${setting.label}`}
                disabled={disabled || fieldDisabled?.(setting) === true}
                title={fieldTitle?.(setting) ?? 'Click to edit'}
                onClick={() => onEdit(setting.id)}>
                {setting.value}
              </button>
            )}
          </dd>
        </div>
      ))}
    </dl>
  )
}
