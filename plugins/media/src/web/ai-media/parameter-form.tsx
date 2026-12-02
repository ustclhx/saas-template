import {
  Checkbox,
  FieldErrors,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
} from '@saas/ui'
import { m } from '@web/paraglide/messages.js'
import { useId } from 'react'
import type { MediaFile } from './client.ts'
import { EMPTY_MEDIA_PARAMETER, type MediaParams, type MediaSchema } from './schema.ts'

/** 文件参数仅从服务端返回或刚确认成功的 ready 文件中选择。 */
export function MediaParameterFields({
  schema,
  params,
  files,
  errors = {},
  disabled = false,
  uploading,
  onChange,
  onUpload,
}: {
  schema: MediaSchema
  params: MediaParams
  files: readonly MediaFile[]
  errors?: Record<string, string[]>
  disabled?: boolean
  uploading?: string | undefined
  onChange: (name: string, value: string | number | boolean | undefined) => void
  onUpload: (name: string, file: File) => void
}) {
  const prefix = useId()
  return Object.entries(schema.properties).map(([name, field]) => {
    const id = `${prefix}-${name}`
    const errorId = `${id}-error`
    const descriptionId = `${id}-description`
    const required = schema.required.includes(name)
    const common = {
      id,
      name,
      required,
      'aria-invalid': (errors[name]?.length ?? 0) > 0 || undefined,
      'aria-describedby':
        [field.description ? descriptionId : null, errors[name]?.length ? errorId : null]
          .filter(Boolean)
          .join(' ') || undefined,
    }
    const value = params[name]
    const fileOptions = [
      { value: EMPTY_MEDIA_PARAMETER, label: m.media_file() },
      ...files
        .filter((file) => file.status === 'ready')
        .map((file) => ({
          value: file.id,
          label: `${file.mime} · ${file.size} B · ${file.id}`,
        })),
    ]
    const selectedFile = fileOptions.find((option) => option.value === value) ?? fileOptions[0]
    const enumOptions = [
      ...(!required
        ? [{ value: EMPTY_MEDIA_PARAMETER, label: m.media_select(), parameter: undefined }]
        : []),
      ...(field.enum?.map((option, index) => ({
        value: String(index),
        label: String(option),
        parameter: option,
      })) ?? []),
    ]
    const selectedEnum =
      enumOptions.find((option) => option.parameter === value) ??
      enumOptions.find((option) => option.value === EMPTY_MEDIA_PARAMETER)
    return (
      <div key={name} className="grid gap-2">
        <Label htmlFor={id}>
          {field.title ?? name}
          {required ? ' *' : ''}
        </Label>
        {field.format === 'file' ? (
          <>
            <Select
              name={name}
              required={required}
              disabled={disabled}
              value={selectedFile?.value ?? EMPTY_MEDIA_PARAMETER}
              onValueChange={(fileId) =>
                onChange(name, fileId === EMPTY_MEDIA_PARAMETER ? undefined : fileId)
              }
            >
              <SelectTrigger
                id={id}
                aria-invalid={common['aria-invalid']}
                aria-describedby={common['aria-describedby']}
                className="w-full"
                placeholder={m.media_file()}
                valueLabel={selectedFile?.label}
              />
              <SelectContent>
                {fileOptions.map((option, index) => (
                  <SelectItem key={option.value} index={index} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Label htmlFor={`${id}-upload`}>{m.media_upload()}</Label>
            <Input
              id={`${id}-upload`}
              type="file"
              accept="image/jpeg,image/png,image/webp,image/gif,video/mp4,video/webm"
              onChange={(event) => {
                const file = event.target.files?.[0]
                if (file) onUpload(name, file)
                event.target.value = ''
              }}
            />
            {uploading === name ? <p role="status">{m.media_uploading()}</p> : null}
          </>
        ) : field.enum ? (
          <Select
            name={name}
            required={required}
            disabled={disabled}
            value={selectedEnum?.value ?? (required ? '' : EMPTY_MEDIA_PARAMETER)}
            onValueChange={(selected) => {
              onChange(name, enumOptions.find((option) => option.value === selected)?.parameter)
            }}
          >
            <SelectTrigger
              id={id}
              aria-invalid={common['aria-invalid']}
              aria-describedby={common['aria-describedby']}
              className="w-full"
              placeholder={m.media_select()}
              valueLabel={selectedEnum?.label}
            />
            <SelectContent>
              {enumOptions.map((option, index) => (
                <SelectItem key={option.value} index={index} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : field.type === 'boolean' ? (
          // 提交读取 params 状态而不是原生表单字段，因此用共享 Checkbox：原生 checkbox 经 Input
          // 会拿到 Input 的触屏 44 高（add-ui-touch-targets 3.4）。
          // required 的布尔参数允许 false，不能用 required 强制勾选。
          <Checkbox
            {...common}
            required={false}
            checked={value === true}
            onCheckedChange={(checked) => onChange(name, checked)}
          />
        ) : field.type === 'number' || field.type === 'integer' ? (
          <Input
            {...common}
            type="number"
            min={field.minimum}
            max={field.maximum}
            step={field.multipleOf ?? (field.type === 'integer' ? 1 : 'any')}
            value={typeof value === 'number' ? value : ''}
            onChange={(event) =>
              onChange(name, event.target.value === '' ? undefined : event.target.valueAsNumber)
            }
          />
        ) : (
          <Input
            {...common}
            type="text"
            minLength={field.minLength}
            maxLength={field.maxLength}
            pattern={field.pattern}
            value={typeof value === 'string' ? value : ''}
            onChange={(event) => onChange(name, event.target.value)}
          />
        )}
        {field.description ? (
          <p id={descriptionId} className="text-muted-foreground text-body">
            {field.description}
          </p>
        ) : null}
        <FieldErrors id={errorId} errors={errors[name] ?? []} />
      </div>
    )
  })
}
