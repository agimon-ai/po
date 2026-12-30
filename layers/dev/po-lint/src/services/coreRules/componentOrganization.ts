import type { RuleDefinition } from '../../types/vibeLint';

export const maxTwoComponentsPerFile: RuleDefinition = {
  rule: 'Each .tsx/.jsx file must contain at most two React component declarations. If two components exist, one must be a Smart/Container component (handles hooks, state, data fetching) and the other must be a Dumb/View component (pure UI receiving all data via props). Single-component files have no Smart/Dumb constraint. Exceptions: barrel/index files that only re-export, and Storybook story files.',
  rationale:
    'Forces colocation of tightly-coupled Smart/Dumb pairs while preventing files from becoming dumping grounds for loosely-related components. More than two components signals the file should be split into separate modules.',
  passExamples: [
    `// Single component , no constraint
export function UserCard({ name, avatar }: UserCardProps) {
  return (
    <div>
      <img src={avatar} />
      <span>{name}</span>
    </div>
  );
}`,
    `// Two components: Smart + Dumb pair
function UserCardView({ name, avatar }: UserCardViewProps) {
  return (
    <div>
      <img src={avatar} />
      <span>{name}</span>
    </div>
  );
}

export function UserCard() {
  const { data } = useQuery(userQueryOptions());
  if (!data) return <Skeleton />;
  return <UserCardView name={data.name} avatar={data.avatar} />;
}`,
  ],
  failExamples: [
    `// Three components in one file , split into separate files
export function UserAvatar({ src }: AvatarProps) { return <img src={src} />; }
export function UserCard({ user }: CardProps) { return <div><UserAvatar src={user.avatar} />{user.name}</div>; }
export function UserList({ users }: ListProps) { return <ul>{users.map(u => <UserCard user={u} />)}</ul>; }`,
    `// Two Smart components , both use hooks/data fetching
export function UserCard() {
  const { data } = useQuery(userQueryOptions());
  return <div>{data?.name}</div>;
}
export function ProjectCard() {
  const { data } = useQuery(projectQueryOptions());
  return <div>{data?.title}</div>;
}`,
  ],
};
