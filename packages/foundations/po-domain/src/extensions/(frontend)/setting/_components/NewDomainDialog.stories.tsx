import { NewDomainDialog } from './NewDomainDialog';

const noop = () => undefined;
const handlers = { onOpenChange: noop, onNameChange: noop, onDescriptionChange: noop, onSubmit: noop };

const meta = {
  title: 'Domain/Settings/NewDomainDialog',
  component: NewDomainDialog,
  tags: ['style-system', 'mockup'],
};
export default meta;

export const Playground = {
  render: () => (
    <div className="min-h-screen w-screen bg-po-bg">
      <NewDomainDialog open name="writing" description="Drafting and editing long-form text" {...handlers} />
    </div>
  ),
};

export const NameTaken = {
  render: () => (
    <div className="min-h-screen w-screen bg-po-bg">
      <NewDomainDialog
        open
        name="coding"
        description=""
        nameError="A domain named coding already exists."
        {...handlers}
      />
    </div>
  ),
};
