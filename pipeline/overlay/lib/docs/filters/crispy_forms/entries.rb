# Copyright (c) 2026 Waylit
# SPDX-License-Identifier: MIT
#
# Entries filter for django-crispy-forms: one Guide entry per page, named by
# its heading. API objects are indexed from objects.inv by the pipeline.

module Docs
  class CrispyForms
    class EntriesFilter < Docs::EntriesFilter
      def get_name
        node = at_css('h1')
        node ? node.content.delete("¶").strip : slug.split('/').last.tr('_', ' ')
      end

      def include_default_entry?
        slug != 'index' # skip only the root page
      end

      def get_type
        'Guide'
      end
    end
  end
end
