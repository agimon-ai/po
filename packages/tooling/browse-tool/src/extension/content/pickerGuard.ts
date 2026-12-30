/**
 * MAIN-world content script: the picker guard must patch the page's own prototypes,
 * which the isolated content world cannot reach. It blocks only in tabs the background
 * marks as driven by Po, so the person's own tabs keep their file pickers.
 */
import { installFilePickerGuard } from '../../utils/filePickerGuard.js';

installFilePickerGuard(true);
