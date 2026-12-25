import Link from 'next/link';
import { NewMark } from '@/components/new-mark';
import { featureGroups } from '@/lib/features';

/** The full list of features, in columns. Each line opens its guide. */
export function FeatureIndex() {
  return (
    <div className="gap-x-14 sm:columns-2 lg:columns-3">
      {featureGroups.map((group) => (
        <section key={group.title} className="mb-11 break-inside-avoid">
          <h3 className="title-3">{group.title}</h3>
          <ul className="mt-2">
            {group.items.map((item) => (
              <li key={item.title}>
                <Link
                  href={item.href}
                  className="flex min-h-10 items-center py-1.5 leading-snug text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
                >
                  <span>
                    {item.title}
                    {item.isNew ? <NewMark /> : null}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}
