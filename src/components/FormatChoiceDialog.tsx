import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import type { LoadedInput } from '@/lib/loadedInput'

export interface FormatChoiceOption {
  label: string
  input: LoadedInput
}

interface FormatChoiceDialogProps {
  /** The collections found in the import; the dialog is open while there are any. */
  options: FormatChoiceOption[] | null
  onChoose: (input: LoadedInput) => void
  onCancel: () => void
}

/** Asks which collection to analyze when one import holds more than one format. Nothing is chosen for the person. */
export function FormatChoiceDialog({ options, onChoose, onCancel }: FormatChoiceDialogProps) {
  return (
    <Dialog open={options !== null} onOpenChange={(open) => !open && onCancel()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Choose a collection to analyze</DialogTitle>
          <DialogDescription>This folder holds more than one collection format. One is analyzed at a time.</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-2">
          {(options ?? []).map((option, index) => (
            <Button
              key={index}
              type="button"
              variant="secondary"
              className="h-auto justify-start whitespace-normal py-2.5 text-left"
              onClick={() => onChoose(option.input)}
            >
              {option.label}
            </Button>
          ))}
        </div>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
